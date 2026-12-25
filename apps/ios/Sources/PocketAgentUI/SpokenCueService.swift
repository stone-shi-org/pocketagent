#if canImport(UIKit)
import AVFAudio
#if canImport(AVFoundation)
import AVFoundation
#endif
import Combine
import Foundation
import PocketAgentCore

/// Opt-in AirPods / headphone spoken status announcements powered by
/// `AVSpeechSynthesizer` with clean background-music ducking (`.duckOthers`)
/// (PA-356, `FreeDev` + `PaidRelease` compatible).
///
/// Privacy & audio-hygiene invariants:
/// - Strictly OFF by default (`SpokenCueSettings.default.isEnabled == false`).
/// - Speaks ONLY when wired headphones or Bluetooth audio (`.headphones`,
///   `.bluetoothA2DP`, `.bluetoothHFP`, `.bluetoothLE`) are connected — never
///   over the phone speaker or receiver.
/// - Suppressed whenever any voice/dictation audio lease is active in
///   `AudioSessionManager` (and stops immediately if a voice lease starts or
///   headphones disconnect).
/// - Uses strictly fixed generic templates + optional sanitized host display
///   label via `SpokenCuePolicy` — never reads prompts, file paths, shell
///   commands, diffs, transcripts, or note text.
/// - Muted while App Lock is active unless the user explicitly opts into
///   `allowWhileLocked` (also default OFF).
@MainActor
public final class SpokenCueService: NSObject, ObservableObject {
    public static let shared = SpokenCueService()

    private static let enabledDefaultsKey = "com.shifamily.pocketagent.spokenCues.enabled.v1"
    private static let allowLockedDefaultsKey = "com.shifamily.pocketagent.spokenCues.allowWhileLocked.v1"

    @Published public private(set) var isEnabled: Bool
    @Published public private(set) var allowWhileLocked: Bool
    @Published public private(set) var isSpeaking: Bool = false

    private let defaults: UserDefaults
    private var lastSpokenAtByKind: [SpokenCueKind: Date] = [:]
    private var isAuthenticated: Bool = false
    private var isLocked: Bool = false
    private var didActivateDuckingSession: Bool = false
    private var voiceLeaseObserverToken: UUID?
    nonisolated(unsafe) private var routeObserver: NSObjectProtocol?

    #if canImport(AVFoundation)
    private lazy var synthesizer: AVSpeechSynthesizer = {
        let synth = AVSpeechSynthesizer()
        synth.delegate = self
        return synth
    }()
    #endif

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        self.isEnabled = defaults.bool(forKey: Self.enabledDefaultsKey)
        self.allowWhileLocked = defaults.bool(forKey: Self.allowLockedDefaultsKey)
        super.init()
        installObservers()
    }

    deinit {
        if let routeObserver {
            NotificationCenter.default.removeObserver(routeObserver)
        }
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

    /// Evaluates every privacy, opt-in, route, voice-lease, App Lock, and cooldown
    /// gate before speaking a strictly generic cue over connected headphones.
    @discardableResult
    public func announce(
        _ request: SpokenCueRequest,
        isLocked lockedOverride: Bool? = nil,
        isAuthenticated authOverride: Bool? = nil,
        now: Date = Date()
    ) -> SpokenCueDecision {
        let effectiveLocked = lockedOverride ?? isLocked
        let effectiveAuthenticated = authOverride ?? isAuthenticated
        let routes = AudioSessionManager.shared.currentOutputRouteKinds()
        let hasVoiceLease = AudioSessionManager.shared.isAudioActive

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

    /// Immediately stops any in-flight utterance and unducks background audio
    /// when no other voice lease owns the audio session.
    public func stopImmediately() {
        #if canImport(AVFoundation)
        if synthesizer.isSpeaking || synthesizer.isPaused {
            synthesizer.stopSpeaking(at: .immediate)
        }
        #endif
        isSpeaking = false
        deactivateDuckingSessionIfNeeded()
    }

    private func speakOnHeadphones(_ text: String) {
        #if canImport(AVFoundation)
        // Re-verify headphones and audio lease right before configuring AVAudioSession.
        guard SpokenCuePolicy.hasHeadphoneOrBluetoothRoute(
            AudioSessionManager.shared.currentOutputRouteKinds()
        ),
        !AudioSessionManager.shared.isAudioActive else {
            return
        }

        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(
                .playback,
                mode: .spokenAudio,
                options: [.duckOthers, .interruptSpokenAudioAndMixWithOthers]
            )
            try session.setActive(true, options: [])
            didActivateDuckingSession = true
        } catch {
            didActivateDuckingSession = false
            return
        }

        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = AVSpeechSynthesisVoice(language: Locale.current.identifier)
            ?? AVSpeechSynthesisVoice(language: "en-US")
        utterance.rate = AVSpeechUtteranceDefaultSpeechRate
        utterance.volume = 0.92
        utterance.preUtteranceDelay = 0.05
        utterance.postUtteranceDelay = 0.05

        isSpeaking = true
        synthesizer.speak(utterance)
        #endif
    }

    private func deactivateDuckingSessionIfNeeded() {
        guard didActivateDuckingSession else { return }
        didActivateDuckingSession = false
        guard !AudioSessionManager.shared.isAudioActive else { return }
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setActive(false, options: [.notifyOthersOnDeactivation])
        } catch {
            // Ignore deactivation errors if another app or system call reclaimed audio.
        }
    }

    private func installObservers() {
        voiceLeaseObserverToken = AudioSessionManager.shared.registerVoiceLeaseStartedObserver { [weak self] in
            self?.stopImmediately()
        }

        routeObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.routeChangeNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.isSpeaking else { return }
                let routes = AudioSessionManager.shared.currentOutputRouteKinds()
                if !SpokenCuePolicy.hasHeadphoneOrBluetoothRoute(routes) {
                    // Headphones unplugged mid-cue: stop immediately so nothing plays on speaker.
                    self.stopImmediately()
                }
            }
        }
    }
}

#if canImport(AVFoundation)
extension SpokenCueService: AVSpeechSynthesizerDelegate {
    public nonisolated func speechSynthesizer(
        _ synthesizer: AVSpeechSynthesizer,
        didFinish utterance: AVSpeechUtterance
    ) {
        Task { @MainActor [weak self] in
            guard let self else { return }
            self.isSpeaking = false
            if !self.synthesizer.isSpeaking {
                self.deactivateDuckingSessionIfNeeded()
            }
        }
    }

    public nonisolated func speechSynthesizer(
        _ synthesizer: AVSpeechSynthesizer,
        didCancel utterance: AVSpeechUtterance
    ) {
        Task { @MainActor [weak self] in
            guard let self else { return }
            self.isSpeaking = false
            if !self.synthesizer.isSpeaking {
                self.deactivateDuckingSessionIfNeeded()
            }
        }
    }
}
#endif
#endif
