#if os(iOS)
import Foundation
import PocketAgentCore
import SwiftUI
import UIKit

// MARK: - iOS / iPadOS Platform Adapter for SharedNotes (PA-456)

public enum NotesPlatformColor {
    public static var background: Color { PocketTheme.background }
    public static var elevated: Color { PocketTheme.elevated }
    public static var text: Color { PocketTheme.text }
    public static var textDim: Color { PocketTheme.textDim }
    public static var border: Color { PocketTheme.border }
    public static var borderStrong: Color { PocketTheme.borderStrong }
    public static var accent: Color { PocketTheme.accent }
    public static var ok: Color { PocketTheme.ok }
    public static var warn: Color { PocketTheme.warn }
    public static var danger: Color { PocketTheme.danger }
}

public enum NotesPlatform {
    public static let isMac: Bool = false
    public static let accessibilityPrefix: String = "nativeNotes"
    public static let treeRowMinHeight: CGFloat = 44
    public static let cardCornerRadius: CGFloat = 10
    public static let codeCardCornerRadius: CGFloat = 12
    public static let codeFontSize: CGFloat = 13

    @MainActor
    public static func copyToPasteboard(_ text: String, isLocked: Bool) {
        guard !isLocked else { return }
        UIPasteboard.general.string = text
    }

    @MainActor
    public static func triggerHaptic(_ style: NativeHapticStyle, isLocked: Bool) {
        HapticsManager.shared.trigger(style, isLocked: isLocked)
    }
}

extension View {
    func notesPointerHighlight(cornerRadius: CGFloat) -> some View {
        self.pocketPointerEffect(.highlight, in: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
    }

    func notesPointerCapsule() -> some View {
        self.pocketPointerEffect(.highlight, in: Capsule())
    }

    func notesNoAutocapitalization() -> some View {
        self.textInputAutocapitalization(.never)
            .autocorrectionDisabled(true)
    }

    @ViewBuilder
    func notesRefreshable(_ action: (@Sendable () async -> Void)?) -> some View {
        if let action {
            self.refreshable {
                await action()
            }
        } else {
            self
        }
    }
}
#endif
