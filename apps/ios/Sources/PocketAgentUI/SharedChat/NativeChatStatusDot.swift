#if canImport(SwiftUI)
import PocketAgentCore
import SwiftUI

// MARK: - Unified 4-State Pulsing Status Dot (PA-463 / PA-165)

/// Reusable status indicator dot shared across iPhone (`NativeHomeView`),
/// iPad (`IPadWideSidebarView`, `IPadSessionTabBarView`), and macOS
/// (`MacNativeHomeView`, `MacSessionTabBarView`).
///
/// Mirrors Web `ChatStatusDot.tsx` / `styles.css`:
/// - `.approval` — orange (`warn`), pulsing (`0.9s` cycle)
/// - `.running` — blue (`accent`), pulsing (`1.2s` cycle)
/// - `.unread` — green (`ok`), pulsing (`1.6s` cycle)
/// - `.idle` — yellow (`idle`, `#D9A300`), steady
/// - `.none` — hidden (`EmptyView`)
///
/// Honors Reduce Motion, Increase Contrast, view disappear, and app backgrounding
/// so hidden or reduced-motion views never allocate repeating animations.
public struct NativeChatStatusDot: View {
    public let state: NativeChatStatusDotState
    public var size: CGFloat
    public var isOnSelectedAccentRow: Bool
    public var includeAccessibilityLabel: Bool

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.scenePhase) private var scenePhase

    @State private var isAppeared = false

    public init(
        state: NativeChatStatusDotState,
        size: CGFloat = 8,
        isOnSelectedAccentRow: Bool = false,
        includeAccessibilityLabel: Bool = true
    ) {
        self.state = state
        self.size = size
        self.isOnSelectedAccentRow = isOnSelectedAccentRow
        self.includeAccessibilityLabel = includeAccessibilityLabel
    }

    private var isSceneVisibleForAnimation: Bool {
        #if os(macOS)
        return scenePhase != .background
        #else
        return scenePhase == .active
        #endif
    }

    private var shouldAnimate: Bool {
        state.isPulsing && !reduceMotion && isAppeared && isSceneVisibleForAnimation
    }

    private var isIncreaseContrast: Bool {
        colorSchemeContrast == .increased
    }

    private var fillColor: Color {
        let isDark = colorScheme == .dark
        switch state {
        case .none:
            return .clear
        case .approval:
            // Light: Web `--warn` (#B26A00); Dark: legible amber-orange (#FF9F0A).
            return isDark
                ? Color(red: 0xFF / 255.0, green: 0x9F / 255.0, blue: 0x0A / 255.0)
                : Color(red: 0xB2 / 255.0, green: 0x6A / 255.0, blue: 0x00 / 255.0)
        case .running:
            // Light: Web `--accent` (#0A66FF); Dark: legible blue (#409CFF).
            return isDark
                ? Color(red: 0x40 / 255.0, green: 0x9C / 255.0, blue: 0xFF / 255.0)
                : Color(red: 0x0A / 255.0, green: 0x66 / 255.0, blue: 0xFF / 255.0)
        case .unread:
            // Light: Web `--ok` (#1FA855); Dark: legible green (#32D74B).
            return isDark
                ? Color(red: 0x32 / 255.0, green: 0xD7 / 255.0, blue: 0x4B / 255.0)
                : Color(red: 0x1F / 255.0, green: 0xA8 / 255.0, blue: 0x55 / 255.0)
        case .idle:
            // Light: PA-463 `--idle` (#D9A300); Dark: bright warm yellow (#F5D033),
            // clearly distinct from dark-mode orange (#FF9F0A).
            return isDark
                ? Color(red: 0xF5 / 255.0, green: 0xD0 / 255.0, blue: 0x33 / 255.0)
                : Color(red: 0xD9 / 255.0, green: 0xA3 / 255.0, blue: 0x00 / 255.0)
        }
    }

    private var strokeColor: Color? {
        if isOnSelectedAccentRow {
            return Color.white.opacity(0.9)
        }
        if isIncreaseContrast {
            return Color.primary.opacity(0.38)
        }
        return nil
    }

    private var strokeWidth: CGFloat {
        isOnSelectedAccentRow ? 1.0 : 0.75
    }

    @ViewBuilder
    public var body: some View {
        if let label = state.accessibilityLabel {
            Group {
                if shouldAnimate, let cycleDuration = state.pulseDurationSeconds {
                    // Swapping out this child view when `shouldAnimate` flips false guarantees
                    // CoreAnimation tears down the repeating animation immediately on disappear,
                    // backgrounding, or Reduce Motion.
                    PulsingStatusDotCircle(
                        fillColor: fillColor,
                        size: size,
                        cycleDuration: cycleDuration,
                        strokeColor: strokeColor,
                        strokeWidth: strokeWidth
                    )
                    .id(state)
                } else {
                    StaticStatusDotCircle(
                        fillColor: fillColor,
                        size: size,
                        strokeColor: strokeColor,
                        strokeWidth: strokeWidth
                    )
                }
            }
            .onAppear {
                isAppeared = true
            }
            .onDisappear {
                isAppeared = false
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(includeAccessibilityLabel ? label : "")
            .accessibilityHidden(!includeAccessibilityLabel)
            .accessibilityIdentifier("statusDot.\(state.rawValue)")
        }
    }
}

private struct StaticStatusDotCircle: View {
    let fillColor: Color
    let size: CGFloat
    let strokeColor: Color?
    let strokeWidth: CGFloat

    var body: some View {
        Circle()
            .fill(fillColor)
            .frame(width: size, height: size)
            .overlay {
                if let strokeColor {
                    Circle()
                        .strokeBorder(strokeColor, lineWidth: strokeWidth)
                }
            }
    }
}

private struct PulsingStatusDotCircle: View {
    let fillColor: Color
    let size: CGFloat
    let cycleDuration: Double
    let strokeColor: Color?
    let strokeWidth: CGFloat

    @State private var isDimmed = false

    var body: some View {
        StaticStatusDotCircle(
            fillColor: fillColor,
            size: size,
            strokeColor: strokeColor,
            strokeWidth: strokeWidth
        )
        .opacity(isDimmed ? 0.32 : 1.0)
        .scaleEffect(isDimmed ? 0.88 : 1.0)
        .onAppear {
            isDimmed = false
            withAnimation(
                .easeInOut(duration: max(0.15, cycleDuration / 2.0))
                    .repeatForever(autoreverses: true)
            ) {
                isDimmed = true
            }
        }
    }
}
#endif
