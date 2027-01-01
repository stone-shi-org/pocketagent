#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - macOS Platform Adapter for SharedNotes (PA-456)

public enum NotesPlatformColor {
    public static var background: Color { Color(nsColor: .textBackgroundColor) }
    public static var elevated: Color { Color(nsColor: .controlBackgroundColor) }
    public static var text: Color { .primary }
    public static var textDim: Color { .secondary }
    public static var border: Color { Color(nsColor: .separatorColor) }
    public static var borderStrong: Color { Color(nsColor: .separatorColor) }
    public static var accent: Color { .accentColor }
    public static var ok: Color { .green }
    public static var warn: Color { .orange }
    public static var danger: Color { .red }
}

public enum NotesPlatform {
    public static let isMac: Bool = true
    public static let accessibilityPrefix: String = "macNotes"
    public static let treeRowMinHeight: CGFloat = 26
    public static let cardCornerRadius: CGFloat = 8
    public static let codeCardCornerRadius: CGFloat = 10
    public static let codeFontSize: CGFloat = 12.5

    @MainActor
    public static func copyToPasteboard(_ text: String, isLocked: Bool) {
        guard !isLocked else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }

    @MainActor
    public static func triggerHaptic(_ style: NativeHapticStyle, isLocked: Bool) {
        // No-op on macOS.
    }
}

extension View {
    func notesPointerHighlight(cornerRadius: CGFloat) -> some View {
        self
    }

    func notesPointerCapsule() -> some View {
        self
    }

    func notesNoAutocapitalization() -> some View {
        self.autocorrectionDisabled(true)
    }

    func notesRefreshable(_ action: (@Sendable () async -> Void)?) -> some View {
        self
    }
}
#endif
