#if canImport(UIKit)
import PocketAgentCore
import SwiftUI

/// Full-screen native SwiftUI Voice Mode overlay (PA-356, `FreeDev` + `PaidRelease`).
///
/// Features:
/// - **120 Hz reactive orb / radial audio waveform** driven by live mic & playback
///   levels from `syncVoiceState` via `TimelineView(.animation(minimumInterval: 1/120))`
///   and hardware-composited SwiftUI `Canvas` (honoring Reduce Motion).
/// - **Transient active-turn caption feed** strictly in memory (cleared immediately
///   on close, App Lock, logout, or server switch; never persisted).
/// - **Large eyes-free controls**: giant tap-anywhere Push-to-Talk / Interrupt center
///   surface, large Mute toggle, End button, haptic turn-boundary pulses, and
///   automatic `KeepAwakeManager` lease while open.
/// - Works seamlessly with `AudioSessionManager` + `MPRemoteCommandCenter` AirPods
///   controls (PA-348) and dismisses immediately when App Lock engages.
public struct VoiceModeView: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    public let state: VoiceModeState
    public let containerSize: CGSize
    public let onPrimaryTap: () -> Void
    public let onToggleMute: () -> Void
    public let onEnd: () -> Void
    public let onMinimize: () -> Void
    public let onOpenApprovals: (() -> Void)?

    public init(
        state: VoiceModeState,
        containerSize: CGSize = .zero,
        onPrimaryTap: @escaping () -> Void,
        onToggleMute: @escaping () -> Void,
        onEnd: @escaping () -> Void,
        onMinimize: @escaping () -> Void,
        onOpenApprovals: (() -> Void)? = nil
    ) {
        self.state = state
        self.containerSize = containerSize
        self.onPrimaryTap = onPrimaryTap
        self.onToggleMute = onToggleMute
        self.onEnd = onEnd
        self.onMinimize = onMinimize
        self.onOpenApprovals = onOpenApprovals
    }

    private var adaptiveCaptionMaxWidth: CGFloat {
        guard containerSize.width > 0 else { return 560 }
        return CGFloat(ExternalDisplayLayout.voiceModeCaptionMaxWidth(sceneWidth: Double(containerSize.width)))
    }

    private var phaseColor: Color {
        if state.voice.muted {
            return PocketTheme.warn
        }
        switch state.effectivePhase {
        case .speaking:
            return PocketTheme.ok
        case .listening:
            return PocketTheme.accent
        case .thinking, .connecting, .reconnecting:
            return Color(red: 0.42, green: 0.56, blue: 1.0)
        case .idle:
            return Color.white.opacity(0.65)
        }
    }

    private var primaryActionTitle: String {
        if state.isInterruptActionPrimary {
            return "Tap anywhere to interrupt"
        }
        if !state.voice.active {
            return "Tap anywhere to start voice"
        }
        if state.voice.muted {
            return "Muted · Tap to speak"
        }
        return state.displayMode == .ptt ? "Tap anywhere to stop" : "Listening · Tap to talk / toggle"
    }

    public var body: some View {
        ZStack {
            backdropLayer
                .ignoresSafeArea()

            VStack(spacing: 0) {
                headerBar
                    .padding(.horizontal, 20)
                    .padding(.top, 12)

                if state.pendingApprovalsCount > 0 {
                    pendingApprovalPill
                        .padding(.top, 10)
                        .padding(.horizontal, 20)
                }

                // Giant eyes-free tap-anywhere Push-to-Talk / Interrupt surface.
                Button {
                    guard !state.isLocked else { return }
                    HapticsManager.shared.trigger(.light, isLocked: state.isLocked)
                    onPrimaryTap()
                } label: {
                    VStack(spacing: 18) {
                        Spacer(minLength: 12)

                        VoiceModeReactiveOrb(
                            micLevel: state.voice.muted ? 0 : state.voice.level,
                            playbackLevel: state.voice.playbackLevel,
                            phase: state.effectivePhase,
                            isMuted: state.voice.muted,
                            isActive: state.voice.active,
                            accentColor: phaseColor,
                            reduceMotion: reduceMotion
                        )
                        .frame(width: 240, height: 240)
                        .accessibilityHidden(true)

                        VStack(spacing: 6) {
                            Text(state.voice.muted ? "Muted" : state.effectivePhase.displayLabel)
                                .font(.title2.weight(.semibold))
                                .foregroundStyle(.white)
                                .accessibilityIdentifier("voiceMode.phaseLabel")

                            Text(primaryActionTitle)
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(.white.opacity(0.72))
                                .multilineTextAlignment(.center)
                                .padding(.horizontal, 24)
                        }

                        Spacer(minLength: 8)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(primaryActionTitle)
                .accessibilityHint("Large eyes-free control for push-to-talk or interrupting assistant speech.")
                .accessibilityIdentifier("voiceMode.primaryActionArea")

                transientCaptionFeed
                    .padding(.horizontal, 20)
                    .padding(.bottom, 16)

                bottomControlsBar
                    .padding(.horizontal, 28)
                    .padding(.bottom, 26)
            }
        }
        .preferredColorScheme(.dark)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("voiceMode.container")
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
                    endRadius: 340
                )
            }
        }
    }

    private var headerBar: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Circle()
                        .fill(state.voice.active ? (state.voice.muted ? PocketTheme.warn : PocketTheme.ok) : Color.white.opacity(0.4))
                        .frame(width: 8, height: 8)
                    Text(state.displayMode.displayTitle)
                        .font(.headline.weight(.semibold))
                        .foregroundStyle(.white)
                }
                if let hostLabel = state.hostLabel, !hostLabel.isEmpty {
                    Text(hostLabel)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.white.opacity(0.68))
                        .lineLimit(1)
                }
            }

            Spacer(minLength: 8)

            Button {
                HapticsManager.shared.trigger(.light, isLocked: state.isLocked)
                onMinimize()
            } label: {
                Image(systemName: "chevron.down")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: 40, height: 40)
                    .background(Color.white.opacity(0.14), in: Circle())
            }
            .buttonStyle(.plain)
            .pocketPointerEffect(.lift, in: Circle())
            .accessibilityLabel("Minimize Voice Mode")
            .accessibilityHint("Closes full-screen Voice Mode and clears live captions.")
            .accessibilityIdentifier("voiceMode.minimizeButton")
        }
    }

    private var pendingApprovalPill: some View {
        Button {
            HapticsManager.shared.trigger(.warning, isLocked: state.isLocked)
            onOpenApprovals?()
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "exclamationmark.shield.fill")
                    .foregroundStyle(PocketTheme.warn)
                Text(
                    state.pendingApprovalsCount == 1
                        ? "1 approval waiting · Open to review"
                        : "\(state.pendingApprovalsCount) approvals waiting · Open to review"
                )
                .font(.caption.weight(.semibold))
                .foregroundStyle(.white)
                Spacer(minLength: 0)
                Image(systemName: "chevron.right")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.white.opacity(0.7))
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(PocketTheme.warn.opacity(0.22), in: Capsule())
            .overlay(
                Capsule()
                    .stroke(PocketTheme.warn.opacity(0.55), lineWidth: 0.75)
            )
        }
        .buttonStyle(.plain)
        .pocketPointerEffect(.lift, in: Capsule())
        .accessibilityIdentifier("voiceMode.approvalPill")
    }

    private var transientCaptionFeed: some View {
        VStack(alignment: .leading, spacing: 8) {
            if state.captions.isEmpty {
                Text(
                    state.voice.active
                        ? "Live turn captions appear here while open and clear automatically when closed."
                        : "Ready for hands-free conversation."
                )
                .font(.footnote)
                .foregroundStyle(.white.opacity(0.50))
                .frame(maxWidth: .infinity, alignment: .center)
                .multilineTextAlignment(.center)
                .padding(.vertical, 10)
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
                                        .foregroundStyle(.white.opacity(line.isFinal ? 0.94 : 0.80))
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .id(line.id)
                            }
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                    }
                    .frame(maxHeight: 132)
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
        .frame(maxWidth: adaptiveCaptionMaxWidth)
        .background(Color.white.opacity(0.08), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .stroke(Color.white.opacity(0.14), lineWidth: 0.75)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("voiceMode.captionFeed")
    }

    private var bottomControlsBar: some View {
        HStack(spacing: 26) {
            if state.displayMode.supportsMute {
                Button {
                    guard !state.isLocked else { return }
                    HapticsManager.shared.trigger(.selection, isLocked: state.isLocked)
                    onToggleMute()
                } label: {
                    VStack(spacing: 6) {
                        Image(systemName: state.voice.muted ? "mic.slash.fill" : "mic.fill")
                            .font(.system(size: 24, weight: .semibold))
                            .foregroundStyle(.white)
                            .frame(width: 68, height: 68)
                            .background(
                                state.voice.muted ? PocketTheme.warn : Color.white.opacity(0.16),
                                in: Circle()
                            )
                        Text(state.voice.muted ? "Unmute" : "Mute")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(.white.opacity(0.84))
                    }
                }
                .buttonStyle(.plain)
                .pocketPointerEffect(.lift, in: Circle())
                .disabled(!state.voice.active)
                .opacity(state.voice.active ? 1.0 : 0.45)
                .accessibilityLabel(state.voice.muted ? "Unmute microphone" : "Mute microphone")
                .accessibilityIdentifier("voiceMode.muteButton")
            }

            Button {
                guard !state.isLocked else { return }
                HapticsManager.shared.trigger(.light, isLocked: state.isLocked)
                onPrimaryTap()
            } label: {
                VStack(spacing: 6) {
                    Image(
                        systemName: state.isInterruptActionPrimary
                            ? "hand.raised.fill"
                            : (state.voice.active ? "waveform" : "mic.badge.plus")
                    )
                    .font(.system(size: 28, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: 82, height: 82)
                    .background(phaseColor, in: Circle())
                    .overlay(
                        Circle()
                            .stroke(Color.white.opacity(0.32), lineWidth: 1)
                    )
                    .shadow(color: phaseColor.opacity(0.45), radius: 14, x: 0, y: 4)

                    Text(
                        state.isInterruptActionPrimary
                            ? "Interrupt"
                            : (state.voice.active ? "Talk" : "Start")
                    )
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.white)
                }
            }
            .buttonStyle(.plain)
            .pocketPointerEffect(.lift, in: Circle())
            .accessibilityLabel(state.isInterruptActionPrimary ? "Interrupt assistant" : "Push to talk")
            .accessibilityIdentifier("voiceMode.pttInterruptButton")

            Button {
                guard !state.isLocked else { return }
                HapticsManager.shared.trigger(.medium, isLocked: state.isLocked)
                onEnd()
            } label: {
                VStack(spacing: 6) {
                    Image(systemName: "xmark")
                        .font(.system(size: 24, weight: .bold))
                        .foregroundStyle(.white)
                        .frame(width: 68, height: 68)
                        .background(PocketTheme.danger, in: Circle())
                    Text("End")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.white.opacity(0.84))
                }
            }
            .buttonStyle(.plain)
            .pocketPointerEffect(.lift, in: Circle())
            .accessibilityLabel("End Voice Mode")
            .accessibilityIdentifier("voiceMode.endButton")
        }
    }
}

/// Hardware-composited 120 Hz reactive orb and harmonic waveform rings rendered
/// via `TimelineView(.animation(minimumInterval: 1/120))` + `Canvas`.
private struct VoiceModeReactiveOrb: View {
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
                        + CGFloat(ringProgress * 16.0)
                        + CGFloat(shapedEnergy * ringProgress * 10.0)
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
                    let barLen = CGFloat(4.0 + shapedEnergy * (22.0 * harmonic + 8.0))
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
