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
#endif
