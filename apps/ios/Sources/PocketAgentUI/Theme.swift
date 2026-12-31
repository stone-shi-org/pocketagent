#if canImport(UIKit)
import PocketAgentCore
import SwiftUI

/// Light-only visual tokens mirroring `apps/web/src/styles.css`.
public enum PocketTheme {
    public static let background = Color.white
    public static let elevated = Color(red: 0xF4 / 255.0, green: 0xF4 / 255.0, blue: 0xF6 / 255.0)
    public static let border = Color(red: 0xE6 / 255.0, green: 0xE6 / 255.0, blue: 0xEB / 255.0)
    public static let borderStrong = Color(red: 0xD3 / 255.0, green: 0xD3 / 255.0, blue: 0xD9 / 255.0)
    public static let text = Color(red: 0x0B / 255.0, green: 0x0B / 255.0, blue: 0x0D / 255.0)
    public static let textDim = Color(red: 0x86 / 255.0, green: 0x86 / 255.0, blue: 0x8B / 255.0)
    public static let accent = Color(red: 0x0A / 255.0, green: 0x66 / 255.0, blue: 0xFF / 255.0)
    public static let ok = Color(red: 0x1F / 255.0, green: 0xA8 / 255.0, blue: 0x55 / 255.0)
    public static let warn = Color(red: 0xB2 / 255.0, green: 0x6A / 255.0, blue: 0x00 / 255.0)
    public static let danger = Color(red: 0xE0 / 255.0, green: 0x2D / 255.0, blue: 0x23 / 255.0)
    public static let ink = Color(red: 0x0B / 255.0, green: 0x0B / 255.0, blue: 0x0D / 255.0)
}

public extension Color {
    init(themeSurface: ThemeSurfacePayload) {
        self.init(
            red: themeSurface.rgb.redUnit,
            green: themeSurface.rgb.greenUnit,
            blue: themeSurface.rgb.blueUnit
        )
    }
}

/// Shell prompt (`>_`) icon matching `apps/web/public/favicon.svg` and `AppIcon.png`.
public struct PocketAgentBrandMark: View {
    public var size: CGFloat

    public init(size: CGFloat = 56) {
        self.size = size
    }

    public var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: size * (7.0 / 32.0), style: .continuous)
                .fill(PocketTheme.ink)
            Canvas { context, canvasSize in
                let scale = canvasSize.width / 32.0
                let style = StrokeStyle(
                    lineWidth: 2.6 * scale,
                    lineCap: .round,
                    lineJoin: .round
                )

                var chevron = Path()
                chevron.move(to: CGPoint(x: 9.0 * scale, y: 12.0 * scale))
                chevron.addLine(to: CGPoint(x: 13.0 * scale, y: 16.0 * scale))
                chevron.addLine(to: CGPoint(x: 9.0 * scale, y: 20.0 * scale))
                context.stroke(chevron, with: .color(.white), style: style)

                var cursor = Path()
                cursor.move(to: CGPoint(x: 17.5 * scale, y: 20.5 * scale))
                cursor.addLine(to: CGPoint(x: 23.0 * scale, y: 20.5 * scale))
                context.stroke(cursor, with: .color(.white), style: style)
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

public enum AppMetadata {
    public static var shortVersion: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.1.0"
    }
}

/// Shared native SwiftUI glass surface modifier used across PA-348 overlays
/// (`NativeBottomDockView`, `ApprovalBannerView`, `VoiceHUDView`, `LiveStatusPillView`).
///
/// Uses genuine iOS 26 Liquid Glass (`.glassEffect()`) when compiled against the
/// iOS 26+ SDK and running on iOS 26+, `.ultraThinMaterial` with specular
/// hairline borders on iOS 17–18, and an opaque high-contrast surface whenever
/// Reduce Transparency is enabled.
public struct PocketGlassSurfaceModifier<S: Shape>: ViewModifier {
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    private let shape: S
    private let interactive: Bool
    private let isDarkSurface: Bool

    public init(shape: S, interactive: Bool = true, isDarkSurface: Bool = false) {
        self.shape = shape
        self.interactive = interactive
        self.isDarkSurface = isDarkSurface
    }

    private var isIncreaseContrast: Bool {
        colorSchemeContrast == .increased
    }

    @ViewBuilder
    public func body(content: Content) -> some View {
        if reduceTransparency {
            content
                .background(
                    isDarkSurface ? Color(white: isIncreaseContrast ? 0.10 : 0.14) : (isIncreaseContrast ? Color(.systemBackground) : PocketTheme.elevated),
                    in: shape
                )
                .overlay(
                    shape.stroke(
                        isDarkSurface
                            ? Color.white.opacity(isIncreaseContrast ? 0.65 : 0.28)
                            : (isIncreaseContrast ? Color(.label).opacity(0.45) : PocketTheme.borderStrong),
                        lineWidth: isIncreaseContrast ? 1.25 : 0.75
                    )
                )
                .shadow(color: .black.opacity(isDarkSurface ? 0.30 : 0.10), radius: 10, x: 0, y: 4)
        } else {
            #if compiler(>=6.2) && os(iOS)
            if #available(iOS 26, *) {
                Group {
                    if interactive {
                        content.glassEffect(.regular.interactive(), in: shape)
                    } else {
                        content.glassEffect(.regular, in: shape)
                    }
                }
                .overlay {
                    if isIncreaseContrast {
                        shape.stroke(
                            isDarkSurface ? Color.white.opacity(0.55) : Color(.label).opacity(0.38),
                            lineWidth: 1.0
                        )
                    }
                }
            } else {
                ultraThinFallback(content)
            }
            #else
            ultraThinFallback(content)
            #endif
        }
    }

    private func ultraThinFallback(_ content: Content) -> some View {
        content
            .background(.ultraThinMaterial, in: shape)
            .overlay(
                shape.stroke(
                    isDarkSurface
                        ? Color.white.opacity(isIncreaseContrast ? 0.55 : 0.24)
                        : (isIncreaseContrast ? Color(.label).opacity(0.42) : Color.white.opacity(0.72)),
                    lineWidth: isIncreaseContrast ? 1.25 : 0.75
                )
            )
            .overlay(
                shape.stroke(
                    isDarkSurface ? Color.black.opacity(0.32) : PocketTheme.borderStrong.opacity(0.45),
                    lineWidth: 0.5
                )
            )
            .shadow(color: .black.opacity(isDarkSurface ? 0.28 : 0.12), radius: 14, x: 0, y: 6)
    }
}

/// Pointer interaction style applied to interactive SwiftUI chrome on iPadOS (`PA-358`).
public enum PocketPointerEffectKind: Equatable, Sendable {
    case lift
    case highlight
}

public extension View {
    func pocketGlassSurface<S: Shape>(
        in shape: S,
        interactive: Bool = true,
        isDarkSurface: Bool = false
    ) -> some View {
        modifier(
            PocketGlassSurfaceModifier(
                shape: shape,
                interactive: interactive,
                isDarkSurface: isDarkSurface
            )
        )
    }

    /// Applies native iPadOS trackpad pointer magnetism (`.hoverEffect(.lift)` or
    /// `.hoverEffect(.highlight)`) scoped to an explicit hover shape (no-op on iPhone).
    @ViewBuilder
    func pocketPointerEffect<S: Shape>(
        _ kind: PocketPointerEffectKind = .highlight,
        in shape: S
    ) -> some View {
        switch kind {
        case .lift:
            self
                .contentShape(.hoverEffect, shape)
                .hoverEffect(.lift)
        case .highlight:
            self
                .contentShape(.hoverEffect, shape)
                .hoverEffect(.highlight)
        }
    }
}
#endif
