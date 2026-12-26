#if canImport(UIKit)
import PocketAgentCore
import SwiftUI

/// Compact floating translucent glass Voice HUD pill (PA-348) displayed while
/// Gemini Live, Live Listen, Note Dictation, or push-to-talk capture is active.
///
/// Renders reactive audio-level bars alongside **Mute/Unmute** (for continuous
/// voice modes) and **Stop** controls, using strictly fixed generic mode labels
/// (never transcripts or prompts) and staying strictly hidden while App Lock is active.
public struct VoiceHUDView: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public let voice: VoiceStateSyncPayload
    public let isLocked: Bool
    public let isDarkSurface: Bool
    public let onToggleMute: () -> Void
    public let onStop: () -> Void
    public let onExpand: (() -> Void)?

    public init(
        voice: VoiceStateSyncPayload,
        isLocked: Bool = false,
        isDarkSurface: Bool = false,
        onToggleMute: @escaping () -> Void,
        onStop: @escaping () -> Void,
        onExpand: (() -> Void)? = nil
    ) {
        self.voice = voice
        self.isLocked = isLocked
        self.isDarkSurface = isDarkSurface
        self.onToggleMute = onToggleMute
        self.onStop = onStop
        self.onExpand = onExpand
    }

    private var barLevels: [Double] {
        NativeVoiceHUDStateMachine.barLevels(level: voice.level, muted: voice.muted, barCount: 5)
    }

    public var body: some View {
        let mode = voice.mode ?? .liveListen
        let dotColor = voice.muted ? PocketTheme.warn : PocketTheme.danger
        let primaryText = isDarkSurface ? Color.white : PocketTheme.text
        let secondaryText = isDarkSurface ? Color.white.opacity(0.72) : PocketTheme.textDim

        HStack(spacing: 10) {
            Circle()
                .fill(dotColor)
                .frame(width: 8, height: 8)
                .accessibilityHidden(true)

            HStack(spacing: 3) {
                ForEach(Array(barLevels.enumerated()), id: \.offset) { _, height in
                    Capsule()
                        .fill(voice.muted ? secondaryText.opacity(0.45) : PocketTheme.accent)
                        .frame(width: 3, height: max(4, CGFloat(height) * 18))
                }
            }
            .frame(height: 18, alignment: .center)
            .animation(
                reduceMotion ? nil : .easeOut(duration: 0.08),
                value: voice.level
            )
            .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 1) {
                Text(mode.compactTitle)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(primaryText)
                    .lineLimit(1)

                Text(voice.muted ? "Muted" : "Live")
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(voice.muted ? PocketTheme.warn : secondaryText)
                    .lineLimit(1)
            }

            if let onExpand {
                Button {
                    guard !isLocked else { return }
                    HapticsManager.shared.trigger(.light, isLocked: isLocked)
                    onExpand()
                } label: {
                    Image(systemName: "arrow.up.left.and.arrow.down.right")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(primaryText)
                        .frame(width: 32, height: 32)
                        .background(
                            (isDarkSurface ? Color.white : Color.black).opacity(0.08),
                            in: Circle()
                        )
                }
                .buttonStyle(.plain)
                .pocketPointerEffect(.lift, in: Circle())
                .accessibilityLabel("Expand full-screen Voice Mode")
                .accessibilityIdentifier("voiceHUD.expandButton")
            }

            if mode.supportsMute {
                Button {
                    guard !isLocked else { return }
                    HapticsManager.shared.trigger(.selection, isLocked: isLocked)
                    onToggleMute()
                } label: {
                    Image(systemName: voice.muted ? "mic.slash.fill" : "mic.fill")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(voice.muted ? .white : primaryText)
                        .frame(width: 32, height: 32)
                        .background(
                            voice.muted
                                ? PocketTheme.warn
                                : (isDarkSurface ? Color.white : Color.black).opacity(0.08),
                            in: Circle()
                        )
                }
                .buttonStyle(.plain)
                .pocketPointerEffect(.lift, in: Circle())
                .accessibilityLabel(voice.muted ? "Unmute microphone" : "Mute microphone")
                .accessibilityIdentifier("voiceHUD.muteButton")
            }

            Button {
                guard !isLocked else { return }
                HapticsManager.shared.trigger(.medium, isLocked: isLocked)
                onStop()
            } label: {
                Image(systemName: "stop.fill")
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(.white)
                    .frame(width: 32, height: 32)
                    .background(PocketTheme.danger, in: Circle())
            }
            .buttonStyle(.plain)
            .pocketPointerEffect(.lift, in: Circle())
            .accessibilityLabel("Stop \(mode.displayTitle)")
            .accessibilityIdentifier("voiceHUD.stopButton")
        }
        .padding(.leading, 14)
        .padding(.trailing, 8)
        .padding(.vertical, 7)
        .pocketGlassSurface(in: Capsule(), interactive: true, isDarkSurface: isDarkSurface)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("voiceHUD.container")
    }
}
#endif
