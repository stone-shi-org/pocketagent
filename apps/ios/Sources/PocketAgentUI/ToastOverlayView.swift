#if canImport(UIKit)
import Combine
import Foundation
import PocketAgentCore
import SwiftUI

public struct NativeToastItem: Identifiable, Equatable, Sendable {
    public let id: UUID
    public let payload: NativeToastPayload

    public init(id: UUID = UUID(), payload: NativeToastPayload) {
        self.id = id
        self.payload = payload
    }
}

/// Scene-scoped presenter for transient native frosted-glass pill toasts (PA-350),
/// such as `"Copied from terminal"` after an OSC52 clipboard write.
///
/// Strictly denied and cleared while App Lock is active; never logs or persists
/// toast text or clipboard contents.
@MainActor
public final class ToastPresenter: ObservableObject {
    @Published public private(set) var currentToast: NativeToastItem?

    private var dismissTask: Task<Void, Never>?

    public init() {}

    public func show(
        _ payload: NativeToastPayload,
        isLocked: Bool,
        durationNanoseconds: UInt64 = NativeToastValidator.defaultDurationNanoseconds
    ) {
        guard AppLockPolicy.allows(bridgeMessage: .showToast(payload), isLocked: isLocked) else {
            dismiss()
            return
        }
        dismissTask?.cancel()
        let item = NativeToastItem(payload: payload)
        currentToast = item
        dismissTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: durationNanoseconds)
            guard !Task.isCancelled, let self else { return }
            if self.currentToast?.id == item.id {
                self.currentToast = nil
            }
            self.dismissTask = nil
        }
    }

    public func dismiss() {
        dismissTask?.cancel()
        dismissTask = nil
        currentToast = nil
    }
}

/// Transient frosted-glass pill toast rendered near the top of the shell.
/// Non-interactive (`.allowsHitTesting(false)`) so it never intercepts terminal
/// or gesture touches.
public struct ToastOverlayView: View {
    public let toast: NativeToastItem
    public let isDarkSurface: Bool

    public init(toast: NativeToastItem, isDarkSurface: Bool = false) {
        self.toast = toast
        self.isDarkSurface = isDarkSurface
    }

    private var iconName: String {
        switch toast.payload.kind {
        case .clipboard:
            return "doc.on.clipboard.fill"
        case .success:
            return "checkmark.circle.fill"
        case .info:
            return "info.circle.fill"
        }
    }

    private var iconColor: Color {
        switch toast.payload.kind {
        case .clipboard, .info:
            return PocketTheme.accent
        case .success:
            return PocketTheme.ok
        }
    }

    public var body: some View {
        let textColor = isDarkSurface ? Color.white : PocketTheme.text

        HStack(spacing: 8) {
            Image(systemName: iconName)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(iconColor)
                .accessibilityHidden(true)

            Text(toast.payload.message)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(textColor)
                .lineLimit(1)
                .truncationMode(.tail)
                .accessibilityIdentifier("toast.message")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
        .pocketGlassSurface(in: Capsule(), interactive: false, isDarkSurface: isDarkSurface)
        .allowsHitTesting(false)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("toast.container")
    }
}
#endif
