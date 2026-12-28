#if os(macOS)
import AVFoundation
import Combine
import Foundation
import PocketAgentCore

/// Opt-in macOS headphone spoken status announcements powered by `AVSpeechSynthesizer`
/// and Foundation-only `SpokenCuePolicy` (PA-425, zero paid entitlements).
///
/// Privacy & audio-hygiene invariants:
/// - Strictly OFF by default (`SpokenCueSettings.default.isEnabled == false`).
/// - Speaks ONLY when wired or Bluetooth headphones are the active macOS output route
///   (detected via `MacAudioCoordinator` CoreAudio inspection) — never over Mac speakers,
///   HDMI/DisplayPort monitors, AirPlay, or room speakers.
/// - Suppressed whenever any voice/dictation/memo/meeting audio lease is active in
///   `MacAudioCoordinator` (and halts immediately if a voice lease begins or headphones
///   disconnect mid-utterance).
/// - Speaks strictly fixed generic templates + optional sanitized host display label via
///   `SpokenCuePolicy` — never reading prompts, shell commands, diffs, file paths,
///   secrets, or note text.
/// - Suppressed while App Lock is active unless the user explicitly opts into
///   `allowWhileLocked` (also default OFF).
@MainActor
public final class MacSpokenCueService: NSObject, ObservableObject {
    public static let shared = MacSpokenCueService()

    private static let enabledDefaultsKey = "com.shifamily.pocketagent.macos.spokenCues.enabled.v1"
    private static let allowLockedDefaultsKey = "com.shifamily.pocketagent.macos.spokenCues.allowWhileLocked.v1"

    @Published public private(set) var isEnabled: Bool
    @Published public private(set) var allowWhileLocked: Bool
    @Published public private(set) var isSpeaking: Bool = false

    private let defaults: UserDefaults
    private let audioCoordinator: MacAudioCoordinator
    private var lastSpokenAtByKind: [SpokenCueKind: Date] = [:]
    private var isAuthenticated: Bool = false
    private var isLocked: Bool = false
    private var voiceLeaseObserverToken: UUID?
    private var routeObserverToken: UUID?

    private lazy var synthesizer: AVSpeechSynthesizer = {
        let synth = AVSpeechSynthesizer()
        synth.delegate = self
        return synth
    }()

    public init(
        defaults: UserDefaults = .standard,
        audioCoordinator: MacAudioCoordinator = .shared
    ) {
        self.defaults = defaults
        self.audioCoordinator = audioCoordinator
        self.isEnabled = defaults.bool(forKey: Self.enabledDefaultsKey)
        self.allowWhileLocked = defaults.bool(forKey: Self.allowLockedDefaultsKey)
        super.init()
        installObservers()
    }

    public var settings: SpokenCueSettings {
        SpokenCueSettings(isEnabled: isEnabled, allowWhileLocked: allowWhileLocked)
    }

    public func setEnabled(_ enabled: Bool) {
        guard isEnabled != enabled else { return }
        isEnabled = enabled
        defaults.set(enabled, forKey: Self.enabledDefaultsKey)
        if !enabled {
            stopImmediately()
        }
    }

    public func setAllowWhileLocked(_ allow: Bool) {
        guard allowWhileLocked != allow else { return }
        allowWhileLocked = allow
        defaults.set(allow, forKey: Self.allowLockedDefaultsKey)
        if !allow && isLocked {
            stopImmediately()
        }
    }

    public func setAuthenticated(_ authenticated: Bool) {
        isAuthenticated = authenticated
        if !authenticated {
            lastSpokenAtByKind.removeAll()
            stopImmediately()
        }
    }

    public func setLocked(_ locked: Bool) {
        isLocked = locked
        if locked && !allowWhileLocked {
            stopImmediately()
        }
    }

    public func handleServerSwitched() {
        lastSpokenAtByKind.removeAll()
        stopImmediately()
    }

    public func handleServerDeleted() {
        lastSpokenAtByKind.removeAll()
        stopImmediately()
    }

    /// Evaluates every opt-in, privacy, headphone-route, voice-lease, App Lock, and
    /// cooldown gate before speaking a strictly generic cue over connected headphones.
    @discardableResult
    public func announce(
        _ request: SpokenCueRequest,
        isLocked lockedOverride: Bool? = nil,
        isAuthenticated authOverride: Bool? = nil,
        now: Date = Date()
    ) -> SpokenCueDecision {
        let effectiveLocked = lockedOverride ?? isLocked
        let effectiveAuthenticated = authOverride ?? isAuthenticated
        let routes = audioCoordinator.currentOutputRouteKinds()
        let hasVoiceLease = audioCoordinator.isAudioActive

        let decision = SpokenCuePolicy.evaluate(
            request: request,
            settings: settings,
            outputRoutes: routes,
            hasActiveVoiceLease: hasVoiceLease,
            isLocked: effectiveLocked,
            isAuthenticated: effectiveAuthenticated,
            now: now,
            lastSpokenAtByKind: lastSpokenAtByKind
        )

        guard case .speak(let text) = decision else {
            return decision
        }

        lastSpokenAtByKind[request.kind] = now
        speakOnHeadphones(text)
        return decision
    }

    /// Plays a safe generic test announcement from Preferences when headphones are connected
    /// and no voice lease is active (respects all `SpokenCuePolicy` gates except cooldown).
    @discardableResult
    public func speakTestCue(isLocked lockedOverride: Bool? = nil) -> SpokenCueDecision {
        let effectiveLocked = lockedOverride ?? isLocked
        let routes = audioCoordinator.currentOutputRouteKinds()
        let hasVoiceLease = audioCoordinator.isAudioActive
        let decision = SpokenCuePolicy.evaluate(
            request: SpokenCueRequest(kind: .agentFinished),
            settings: settings,
            outputRoutes: routes,
            hasActiveVoiceLease: hasVoiceLease,
            isLocked: effectiveLocked,
            isAuthenticated: true,
            now: Date(),
            lastSpokenAtByKind: [:],
            cooldownSeconds: 0
        )
        guard case .speak(let text) = decision else {
            return decision
        }
        speakOnHeadphones(text)
        return decision
    }

    /// Immediately stops any in-flight spoken status utterance.
    public func stopImmediately() {
        if synthesizer.isSpeaking || synthesizer.isPaused {
            synthesizer.stopSpeaking(at: .immediate)
        }
        isSpeaking = false
    }

    private func speakOnHeadphones(_ text: String) {
        // Re-verify headphone route and active voice lease right before speaking.
        guard SpokenCuePolicy.hasHeadphoneOrBluetoothRoute(
            audioCoordinator.currentOutputRouteKinds()
        ),
        !audioCoordinator.isAudioActive else {
            return
        }

        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = AVSpeechSynthesisVoice(language: Locale.current.identifier)
            ?? AVSpeechSynthesisVoice(language: "en-US")
        utterance.rate = AVSpeechUtteranceDefaultSpeechRate
        utterance.volume = 0.90
        utterance.preUtteranceDelay = 0.04
        utterance.postUtteranceDelay = 0.04

        isSpeaking = true
        synthesizer.speak(utterance)
    }

    private func installObservers() {
        voiceLeaseObserverToken = audioCoordinator.registerVoiceLeaseStartedObserver { [weak self] in
            self?.stopImmediately()
        }
        routeObserverToken = audioCoordinator.registerOutputRouteChangedObserver { [weak self] routes in
            guard let self, self.isSpeaking else { return }
            if !SpokenCuePolicy.hasHeadphoneOrBluetoothRoute(routes) {
                // Headphones unplugged mid-cue: stop immediately so nothing plays on speakers.
                self.stopImmediately()
            }
        }
    }
}

extension MacSpokenCueService: AVSpeechSynthesizerDelegate {
    public nonisolated func speechSynthesizer(
        _ synthesizer: AVSpeechSynthesizer,
        didFinish utterance: AVSpeechUtterance
    ) {
        Task { @MainActor [weak self] in
            guard let self else { return }
            if !self.synthesizer.isSpeaking {
                self.isSpeaking = false
            }
        }
    }

    public nonisolated func speechSynthesizer(
        _ synthesizer: AVSpeechSynthesizer,
        didCancel utterance: AVSpeechUtterance
    ) {
        Task { @MainActor [weak self] in
            guard let self else { return }
            if !self.synthesizer.isSpeaking {
                self.isSpeaking = false
            }
        }
    }
}
#endif
