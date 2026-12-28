#if os(macOS)
import Combine
import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - Window-Scoped Voice Mode & Voice HUD Store

/// Per-window `@MainActor` store backing `MacVoiceModeView`, `MacVoiceHUDView`,
/// automatic `MacKeepAwakeManager` leases, and `MPNowPlayingInfoCenter` /
/// `MPRemoteCommandCenter` state via Foundation-only `VoiceModeState` and
/// `NativeVoiceHUDStateMachine` (PA-425).
@MainActor
public final class MacVoiceModeStore: ObservableObject {
    @Published public private(set) var voiceHUD = NativeVoiceHUDStateMachine()
    @Published public private(set) var voiceMode = VoiceModeState()
    @Published public private(set) var isLocked: Bool

    public var onNowPlayingChanged: ((VoiceNowPlayingSnapshot?) -> Void)?

    private let keepAwakeLeaseID = UUID()
    private let keepAwakeManager: MacKeepAwakeManager

    public init(
        isLocked: Bool = false,
        keepAwakeManager: MacKeepAwakeManager = .shared
    ) {
        self.isLocked = isLocked
        self.keepAwakeManager = keepAwakeManager
        self.voiceMode = VoiceModeState(isLocked: isLocked)
    }

    public var isVoiceHUDVisible: Bool {
        voiceHUD.isHUDVisible(isLocked: isLocked) && !voiceMode.isPresented
    }

    public var isVoiceModePresented: Bool {
        voiceMode.isPresented && !isLocked
    }

    @discardableResult
    public func openVoiceMode(
        mode: NativeVoiceMode? = nil,
        hostLabel: String? = nil
    ) -> Bool {
        let opened = voiceMode.open(
            mode: mode ?? voiceHUD.voice.mode,
            hostLabel: hostLabel,
            isLocked: isLocked
        )
        syncKeepAwakeLease()
        return opened
    }

    public func dismissVoiceMode() {
        voiceMode.dismiss()
        syncKeepAwakeLease()
    }

    public func endVoiceModeSession() -> NativeChromeActionPayload? {
        let action = voiceMode.actionForEndSession(isLocked: isLocked)
        syncKeepAwakeLease()
        return action
    }

    public func actionForPrimaryTap() -> NativeChromeActionPayload? {
        voiceMode.actionForPrimaryTap(isLocked: isLocked)
    }

    public func actionForToggleMute() -> NativeChromeActionPayload? {
        voiceMode.actionForToggleMute(isLocked: isLocked)
    }

    public func actionForHUDToggleMute() -> NativeChromeActionPayload? {
        voiceHUD.actionForHUDToggleMute(isLocked: isLocked)
    }

    public func actionForHUDStop() -> NativeChromeActionPayload? {
        voiceHUD.actionForHUDStop(isLocked: isLocked)
    }

    public func actionForRemoteCommand(_ command: NativeRemoteMediaCommand) -> NativeChromeActionPayload? {
        voiceHUD.actionForRemoteCommand(command, isLocked: isLocked)
    }

    public func applyVoiceState(_ payload: VoiceStateSyncPayload) {
        voiceHUD.applyVoiceSync(payload)
        _ = voiceMode.applyVoiceState(payload, isLocked: isLocked)
        syncKeepAwakeLease()
        onNowPlayingChanged?(voiceHUD.nowPlayingSnapshot)
    }

    public func applyAudioLease(_ active: Bool) {
        voiceHUD.setAudioLease(active)
        if !active {
            _ = voiceMode.applyVoiceState(.inactive, isLocked: isLocked)
            syncKeepAwakeLease()
        }
        onNowPlayingChanged?(voiceHUD.nowPlayingSnapshot)
    }

    public func syncPendingApprovalsCount(_ count: Int) {
        voiceMode.syncPendingApprovalsCount(count, isLocked: isLocked)
    }

    public func notePendingApprovalArrived() {
        _ = voiceMode.notePendingApprovalArrived(isLocked: isLocked)
    }

    public func setLocked(_ locked: Bool) {
        isLocked = locked
        voiceMode.setLocked(locked)
        syncKeepAwakeLease()
    }

    public func handleLogout() {
        voiceHUD.clearAll()
        voiceMode.handleLogout()
        syncKeepAwakeLease()
        onNowPlayingChanged?(nil)
    }

    public func handleServerSwitched() {
        voiceHUD.clearAll()
        voiceMode.handleServerSwitched()
        syncKeepAwakeLease()
        onNowPlayingChanged?(nil)
    }

    public func handleServerDeleted() {
        voiceHUD.clearAll()
        voiceMode.handleServerDeleted()
        syncKeepAwakeLease()
        onNowPlayingChanged?(nil)
    }

    public func teardown() {
        keepAwakeManager.setNativeLease(false, for: keepAwakeLeaseID)
        handleLogout()
    }

    private func syncKeepAwakeLease() {
        keepAwakeManager.setNativeLease(
            voiceMode.shouldHoldKeepAwakeLease,
            for: keepAwakeLeaseID
        )
    }
}

// MARK: - Full-Window Native macOS Voice Mode View (120 Hz Orb + Memory-Only Captions)

/// Native macOS 14+ Voice Mode view (PA-425, mirrors iOS PA-356 `VoiceModeView`).
///
/// Features:
/// - **120 Hz reactive orb & 36 radial harmonic waveform spokes** via `TimelineView` +
///   hardware-composited `Canvas` (honoring Reduce Motion & Reduce Transparency).
/// - **Eyes-free desktop controls**: giant clickable Push-to-Talk / Interrupt center orb,
///   Mute, End, Minimize, and keyboard shortcuts (`Space`, `M`, `Esc`, `⌘.`).
/// - **Automatic `MacKeepAwakeManager` lease** held strictly while presented and unlocked.
/// - **Strictly in-memory active-turn captions** cleared immediately on dismiss, App Lock,
///   logout, server switch, or server delete.
/// - **Explicit microphone & route visibility** backed by `MacAudioCoordinator`.
public struct MacVoiceModeView: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    @ObservedObject private var audioCoordinator = MacAudioCoordinator.shared

    public let state: VoiceModeState
    public let onPrimaryTap: () -> Void
    public let onToggleMute: () -> Void
    public let onEnd: () -> Void
    public let onMinimize: () -> Void
    public let onOpenApprovals: (() -> Void)?
    public let onOpenWebVoice: (() -> Void)?

    public init(
        state: VoiceModeState,
        onPrimaryTap: @escaping () -> Void,
        onToggleMute: @escaping () -> Void,
        onEnd: @escaping () -> Void,
        onMinimize: @escaping () -> Void,
        onOpenApprovals: (() -> Void)? = nil,
        onOpenWebVoice: (() -> Void)? = nil
    ) {
        self.state = state
        self.onPrimaryTap = onPrimaryTap
        self.onToggleMute = onToggleMute
        self.onEnd = onEnd
        self.onMinimize = onMinimize
        self.onOpenApprovals = onOpenApprovals
        self.onOpenWebVoice = onOpenWebVoice
    }

    private var phaseColor: Color {
        if state.voice.muted {
            return .orange
        }
        switch state.effectivePhase {
        case .speaking:
            return .green
        case .listening:
            return Color(red: 0.25, green: 0.62, blue: 1.0)
        case .thinking, .connecting, .reconnecting:
            return Color(red: 0.45, green: 0.56, blue: 1.0)
        case .idle:
            return Color.white.opacity(0.65)
        }
    }

    private var nativeMicBusyOwner: AudioMicOwnerKind? {
        guard let owner = audioCoordinator.activeMicOwner, owner != .webVoice else {
            return nil
        }
        return owner
    }

    private var primaryActionTitle: String {
        if let busy = nativeMicBusyOwner {
            return "Microphone busy with \(busy.displayName)"
        }
        if state.isInterruptActionPrimary {
            return "Click orb or press Space to interrupt"
        }
        if !state.voice.active {
            return "Click orb or press Space to start voice"
        }
        if state.voice.muted {
            return "Muted · Click or press Space to speak"
        }
        return state.displayMode == .ptt
            ? "Click orb or press Space to stop"
            : "Listening · Click orb or press Space to toggle"
    }

    public var body: some View {
        GeometryReader { proxy in
            let captionWidth = CGFloat(
                ExternalDisplayLayout.voiceModeCaptionMaxWidth(sceneWidth: Double(proxy.size.width))
            )

            ZStack {
                backdropLayer
                    .ignoresSafeArea()

                VStack(spacing: 0) {
                    headerBar
                        .padding(.horizontal, 24)
                        .padding(.top, 18)

                    if let busy = nativeMicBusyOwner {
                        micConflictBanner(owner: busy)
                            .padding(.top, 10)
                            .padding(.horizontal, 24)
                    }

                    if state.pendingApprovalsCount > 0 {
                        pendingApprovalPill
                            .padding(.top, 10)
                            .padding(.horizontal, 24)
                    }

                    // Giant click-anywhere Push-to-Talk / Interrupt center orb surface.
                    Button {
                        guard !state.isLocked, nativeMicBusyOwner == nil else { return }
                        onPrimaryTap()
                    } label: {
                        VStack(spacing: 18) {
                            Spacer(minLength: 10)

                            MacVoiceModeReactiveOrb(
                                micLevel: state.voice.muted ? 0 : state.voice.level,
                                playbackLevel: state.voice.playbackLevel,
                                phase: state.effectivePhase,
                                isMuted: state.voice.muted,
                                isActive: state.voice.active,
                                accentColor: phaseColor,
                                reduceMotion: reduceMotion
                            )
                            .frame(width: 224, height: 224)
                            .accessibilityHidden(true)

                            VStack(spacing: 6) {
                                Text(state.voice.muted ? "Muted" : state.effectivePhase.displayLabel)
                                    .font(.title2.weight(.semibold))
                                    .foregroundStyle(.white)
                                    .accessibilityIdentifier("macVoiceMode.phaseLabel")

                                Text(primaryActionTitle)
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(.white.opacity(0.74))
                                    .multilineTextAlignment(.center)
                                    .padding(.horizontal, 24)
                            }

                            Spacer(minLength: 8)
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(state.isLocked || nativeMicBusyOwner != nil)
                    .accessibilityLabel(primaryActionTitle)
                    .accessibilityIdentifier("macVoiceMode.primaryActionArea")

                    transientCaptionFeed(maxWidth: captionWidth)
                        .padding(.horizontal, 24)
                        .padding(.bottom, 16)

                    bottomControlsBar
                        .padding(.horizontal, 28)
                        .padding(.bottom, 22)
                }
            }
        }
        .preferredColorScheme(.dark)
        .focusable()
        .onKeyPress { press in
            handleKeyPress(press)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("macVoiceMode.container")
    }

    private func handleKeyPress(_ press: KeyPress) -> KeyPress.Result {
        let key: String
        if press.key == .space {
            key = " "
        } else if press.key == .escape {
            key = "\u{1B}"
        } else {
            key = press.characters
        }
        let hasCommand = press.modifiers.contains(.command)
        let hasCtrlOrOpt = press.modifiers.contains(.control) || press.modifiers.contains(.option)

        guard let action = MacVoiceModeKeyboardRouter.resolve(
            key: key,
            hasCommandModifier: hasCommand,
            hasControlOrOptionModifier: hasCtrlOrOpt,
            state: state
        ) else {
            return .ignored
        }

        switch action {
        case .primaryTap:
            guard nativeMicBusyOwner == nil else { return .handled }
            onPrimaryTap()
        case .toggleMute:
            onToggleMute()
        case .minimize:
            onMinimize()
        case .endSession:
            onEnd()
        }
        return .handled
    }

    @ViewBuilder
    private var backdropLayer: some View {
        if reduceTransparency {
            Color(red: 0.05, green: 0.06, blue: 0.09)
        } else {
            ZStack {
                LinearGradient(
                    colors: [
                        Color(red: 0.04, green: 0.06, blue: 0.11),
                        Color(red: 0.07, green: 0.09, blue: 0.15),
                        Color(red: 0.03, green: 0.04, blue: 0.07),
                    ],
                    startPoint: .topLeading,
                    endPoint: .bottomTrailing
                )

                RadialGradient(
                    colors: [
                        phaseColor.opacity(0.24 + state.visualEnergy * 0.18),
                        Color.clear,
                    ],
                    center: .center,
                    startRadius: 20,
                    endRadius: 360
                )
            }
        }
    }

    private var headerBar: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 8) {
                    Circle()
                        .fill(state.voice.active ? (state.voice.muted ? Color.orange : Color.green) : Color.white.opacity(0.4))
                        .frame(width: 8, height: 8)
                    Text(state.displayMode.displayTitle)
                        .font(.headline.weight(.semibold))
                        .foregroundStyle(.white)
                    if let hostLabel = state.hostLabel, !hostLabel.isEmpty {
                        Text("· \(hostLabel)")
                            .font(.subheadline)
                            .foregroundStyle(.white.opacity(0.68))
                            .lineLimit(1)
                    }
                }
                HStack(spacing: 8) {
                    Label(
                        state.voice.active && !state.voice.muted
                            ? "Mic live: \(audioCoordinator.currentInputDeviceName ?? "Default Microphone")"
                            : "Mic: \(audioCoordinator.currentInputDeviceName ?? "Default Microphone")",
                        systemImage: state.voice.active && !state.voice.muted ? "mic.fill" : "mic"
                    )
                    .font(.caption)
                    .foregroundStyle(state.voice.active && !state.voice.muted ? .green : .white.opacity(0.65))
                    .lineLimit(1)

                    if audioCoordinator.hasHeadphoneOutput {
                        Label("Headphones", systemImage: "headphones")
                            .font(.caption)
                            .foregroundStyle(.white.opacity(0.65))
                    }
                }
            }

            Spacer(minLength: 12)

            if let onOpenWebVoice {
                Button {
                    onOpenWebVoice()
                } label: {
                    Label("Full Web", systemImage: "safari")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.white.opacity(0.9))
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(Color.white.opacity(0.12), in: Capsule())
                }
                .buttonStyle(.plain)
                .help("Open voice controls in full web view")
                .accessibilityIdentifier("macVoiceMode.openWebVoiceButton")
            }

            Button {
                onMinimize()
            } label: {
                Image(systemName: "chevron.down")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: 34, height: 34)
                    .background(Color.white.opacity(0.14), in: Circle())
            }
            .buttonStyle(.plain)
            .help("Minimize Voice Mode (Esc)")
            .accessibilityLabel("Minimize Voice Mode")
            .accessibilityIdentifier("macVoiceMode.minimizeButton")
        }
    }

    private func micConflictBanner(owner: AudioMicOwnerKind) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "mic.slash.fill")
                .foregroundStyle(.orange)
            Text(OnDeviceSpeechBlockReason.micBusy(owner).userMessage)
                .font(.caption.weight(.medium))
                .foregroundStyle(.white)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(Color.orange.opacity(0.22), in: Capsule())
        .overlay(
            Capsule()
                .stroke(Color.orange.opacity(0.55), lineWidth: 0.75)
        )
        .accessibilityIdentifier("macVoiceMode.micConflictBanner")
    }

    private var pendingApprovalPill: some View {
        Button {
            onOpenApprovals?()
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "exclamationmark.shield.fill")
                    .foregroundStyle(.orange)
                Text(
                    state.pendingApprovalsCount == 1
                        ? "1 approval waiting · Open Attention Inbox to review"
                        : "\(state.pendingApprovalsCount) approvals waiting · Open Attention Inbox to review"
                )
                .font(.caption.weight(.semibold))
                .foregroundStyle(.white)
                Spacer(minLength: 0)
                Image(systemName: "chevron.right")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.white.opacity(0.7))
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 9)
            .background(Color.orange.opacity(0.22), in: Capsule())
            .overlay(
                Capsule()
                    .stroke(Color.orange.opacity(0.55), lineWidth: 0.75)
            )
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("macVoiceMode.approvalPill")
    }

    private func transientCaptionFeed(maxWidth: CGFloat) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if state.captions.isEmpty {
                Text(
                    state.voice.active
                        ? "Live turn captions appear here in memory only and clear immediately when closed or locked."
                        : "Ready for hands-free conversation. Keep Awake stays active while Voice Mode is open."
                )
                .font(.footnote)
                .foregroundStyle(.white.opacity(0.54))
                .frame(maxWidth: .infinity, alignment: .center)
                .multilineTextAlignment(.center)
                .padding(.vertical, 10)
                .padding(.horizontal, 14)
            } else {
                ScrollViewReader { proxy in
                    ScrollView {
                        VStack(alignment: .leading, spacing: 8) {
                            ForEach(state.captions) { line in
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(line.role.displayLabel)
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(
                                            line.role == .user
                                                ? Color(red: 0.52, green: 0.76, blue: 1.0)
                                                : Color(red: 0.48, green: 0.90, blue: 0.65)
                                        )
                                    Text(line.text)
                                        .font(.subheadline)
                                        .foregroundStyle(.white.opacity(line.isFinal ? 0.95 : 0.80))
                                        .fixedSize(horizontal: false, vertical: true)
                                        .textSelection(.enabled)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .id(line.id)
                            }
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                    }
                    .frame(maxHeight: 136)
                    .onChange(of: state.captions.last?.text) { _, _ in
                        if let lastID = state.captions.last?.id {
                            if reduceMotion {
                                proxy.scrollTo(lastID, anchor: .bottom)
                            } else {
                                withAnimation(.easeOut(duration: 0.14)) {
                                    proxy.scrollTo(lastID, anchor: .bottom)
                                }
                            }
                        }
                    }
                }
            }
        }
        .frame(maxWidth: maxWidth)
        .background(Color.white.opacity(0.08), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(Color.white.opacity(0.14), lineWidth: 0.75)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("macVoiceMode.captionFeed")
    }

    private var bottomControlsBar: some View {
        HStack(spacing: 28) {
            if state.displayMode.supportsMute {
                Button {
                    guard !state.isLocked else { return }
                    onToggleMute()
                } label: {
                    VStack(spacing: 6) {
                        Image(systemName: state.voice.muted ? "mic.slash.fill" : "mic.fill")
                            .font(.system(size: 22, weight: .semibold))
                            .foregroundStyle(.white)
                            .frame(width: 60, height: 60)
                            .background(
                                state.voice.muted ? Color.orange : Color.white.opacity(0.16),
                                in: Circle()
                            )
                        Text(state.voice.muted ? "Unmute (M)" : "Mute (M)")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(.white.opacity(0.84))
                    }
                }
                .buttonStyle(.plain)
                .disabled(!state.voice.active)
                .opacity(state.voice.active ? 1.0 : 0.45)
                .accessibilityLabel(state.voice.muted ? "Unmute microphone" : "Mute microphone")
                .accessibilityIdentifier("macVoiceMode.muteButton")
            }

            Button {
                guard !state.isLocked, nativeMicBusyOwner == nil else { return }
                onPrimaryTap()
            } label: {
                VStack(spacing: 6) {
                    Image(
                        systemName: state.isInterruptActionPrimary
                            ? "hand.raised.fill"
                            : (state.voice.active ? "waveform" : "mic.badge.plus")
                    )
                    .font(.system(size: 26, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: 74, height: 74)
                    .background(phaseColor, in: Circle())
                    .overlay(
                        Circle()
                            .stroke(Color.white.opacity(0.32), lineWidth: 1)
                    )
                    .shadow(color: phaseColor.opacity(0.45), radius: 14, x: 0, y: 4)

                    Text(
                        state.isInterruptActionPrimary
                            ? "Interrupt (Space)"
                            : (state.voice.active ? "Talk (Space)" : "Start (Space)")
                    )
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.white)
                }
            }
            .buttonStyle(.plain)
            .disabled(state.isLocked || nativeMicBusyOwner != nil)
            .accessibilityLabel(state.isInterruptActionPrimary ? "Interrupt assistant" : "Push to talk")
            .accessibilityIdentifier("macVoiceMode.pttInterruptButton")

            Button {
                guard !state.isLocked else { return }
                onEnd()
            } label: {
                VStack(spacing: 6) {
                    Image(systemName: "xmark")
                        .font(.system(size: 22, weight: .bold))
                        .foregroundStyle(.white)
                        .frame(width: 60, height: 60)
                        .background(Color.red, in: Circle())
                    Text("End (⌘.)")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.white.opacity(0.84))
                }
            }
            .buttonStyle(.plain)
            .accessibilityLabel("End Voice Mode")
            .accessibilityIdentifier("macVoiceMode.endButton")
        }
    }
}

// MARK: - Compact Floating Voice HUD Pill (Shown When Voice Active & Minimized)

/// Compact translucent capsule surfaced at the top of `MacShellWindowView` while a voice
/// session is active and `MacVoiceModeView` is minimized (PA-425).
public struct MacVoiceHUDView: View {
    public let voice: VoiceStateSyncPayload
    public let isLocked: Bool
    public let onToggleMute: () -> Void
    public let onStop: () -> Void
    public let onExpand: () -> Void

    public init(
        voice: VoiceStateSyncPayload,
        isLocked: Bool,
        onToggleMute: @escaping () -> Void,
        onStop: @escaping () -> Void,
        onExpand: @escaping () -> Void
    ) {
        self.voice = voice
        self.isLocked = isLocked
        self.onToggleMute = onToggleMute
        self.onStop = onStop
        self.onExpand = onExpand
    }

    public var body: some View {
        let levels = NativeVoiceHUDStateMachine.barLevels(level: voice.level, muted: voice.muted, barCount: 5)
        HStack(spacing: 10) {
            Button(action: onExpand) {
                HStack(spacing: 8) {
                    HStack(alignment: .center, spacing: 2.5) {
                        ForEach(Array(levels.enumerated()), id: \.offset) { _, bar in
                            Capsule()
                                .fill(voice.muted ? Color.orange : Color.accentColor)
                                .frame(width: 3, height: max(4, CGFloat(bar) * 16))
                        }
                    }
                    .frame(height: 16)

                    Text(voice.mode?.compactTitle ?? "Voice")
                        .font(.caption.weight(.semibold))
                    if voice.muted {
                        Text("Muted")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(.orange)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help("Expand Voice Mode")
            .accessibilityIdentifier("macVoiceHUD.expandButton")

            if voice.mode?.supportsMute == true {
                Button(action: onToggleMute) {
                    Image(systemName: voice.muted ? "mic.slash.fill" : "mic.fill")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(voice.muted ? .orange : .primary)
                }
                .buttonStyle(.borderless)
                .disabled(isLocked)
                .help(voice.muted ? "Unmute microphone" : "Mute microphone")
                .accessibilityIdentifier("macVoiceHUD.muteButton")
            }

            Button(action: onStop) {
                Image(systemName: "stop.circle.fill")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.red)
            }
            .buttonStyle(.borderless)
            .disabled(isLocked)
            .help("End voice session")
            .accessibilityIdentifier("macVoiceHUD.stopButton")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(.ultraThinMaterial, in: Capsule())
        .overlay(
            Capsule()
                .stroke(Color(nsColor: .separatorColor).opacity(0.6), lineWidth: 0.75)
        )
        .shadow(color: .black.opacity(0.18), radius: 8, y: 2)
        .accessibilityIdentifier("macVoiceHUD.pill")
    }
}

// MARK: - 120 Hz Hardware-Composited Reactive Orb Canvas

private struct MacVoiceModeReactiveOrb: View {
    let micLevel: Double
    let playbackLevel: Double
    let phase: NativeVoicePhase
    let isMuted: Bool
    let isActive: Bool
    let accentColor: Color
    let reduceMotion: Bool

    var body: some View {
        TimelineView(.animation(minimumInterval: 1.0 / 120.0, paused: reduceMotion)) { timeline in
            let t = reduceMotion ? 0.0 : timeline.date.timeIntervalSinceReferenceDate
            let rawEnergy = isMuted ? 0.0 : max(micLevel, playbackLevel)
            let shapedEnergy = min(1.0, pow(max(0.0, rawEnergy), 0.55))

            Canvas { context, size in
                let center = CGPoint(x: size.width / 2, y: size.height / 2)
                let baseRadius = min(size.width, size.height) * 0.27
                let breathe = reduceMotion ? 0.0 : sin(t * 2.2) * (isActive ? 4.5 : 2.0)
                let orbRadius = baseRadius + CGFloat(shapedEnergy * 24.0) + CGFloat(breathe)

                // Outer reactive halo rings.
                for ringIndex in 0..<3 {
                    let ringProgress = Double(ringIndex + 1)
                    let ringRadius = orbRadius
                        + CGFloat(ringProgress * 15.0)
                        + CGFloat(shapedEnergy * ringProgress * 9.5)
                    let ringAlpha = max(0.06, (0.28 - ringProgress * 0.07) * (0.55 + shapedEnergy * 0.7))
                    let ringRect = CGRect(
                        x: center.x - ringRadius,
                        y: center.y - ringRadius,
                        width: ringRadius * 2,
                        height: ringRadius * 2
                    )
                    context.stroke(
                        Path(ellipseIn: ringRect),
                        with: .color(accentColor.opacity(ringAlpha)),
                        lineWidth: ringIndex == 0 ? 2.0 : 1.25
                    )
                }

                // 36 radial harmonic waveform spokes around the orb perimeter.
                let barCount = 36
                for idx in 0..<barCount {
                    let angle = (Double(idx) / Double(barCount)) * (.pi * 2.0)
                    let waveA = sin(angle * 3.0 + t * 4.2)
                    let waveB = cos(angle * 5.0 - t * 3.1)
                    let harmonic = (waveA * 0.6 + waveB * 0.4 + 1.0) * 0.5
                    let barLen = CGFloat(4.0 + shapedEnergy * (20.0 * harmonic + 8.0))
                    let innerR = orbRadius + 4
                    let outerR = innerR + barLen

                    let start = CGPoint(
                        x: center.x + CGFloat(cos(angle)) * innerR,
                        y: center.y + CGFloat(sin(angle)) * innerR
                    )
                    let end = CGPoint(
                        x: center.x + CGFloat(cos(angle)) * outerR,
                        y: center.y + CGFloat(sin(angle)) * outerR
                    )
                    var barPath = Path()
                    barPath.move(to: start)
                    barPath.addLine(to: end)
                    context.stroke(
                        barPath,
                        with: .color(accentColor.opacity(0.32 + shapedEnergy * 0.58)),
                        style: StrokeStyle(lineWidth: 2.5, lineCap: .round)
                    )
                }

                // Core glowing orb.
                let orbRect = CGRect(
                    x: center.x - orbRadius,
                    y: center.y - orbRadius,
                    width: orbRadius * 2,
                    height: orbRadius * 2
                )
                let gradient = Gradient(colors: [
                    Color.white.opacity(0.88),
                    accentColor.opacity(0.95),
                    accentColor.opacity(0.45),
                ])
                context.fill(
                    Path(ellipseIn: orbRect),
                    with: .radialGradient(
                        gradient,
                        center: CGPoint(x: center.x - orbRadius * 0.22, y: center.y - orbRadius * 0.22),
                        startRadius: 2,
                        endRadius: orbRadius * 1.15
                    )
                )
            }
        }
    }
}
#endif
