import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - Cross-Platform Shared Chat Bridge (PA-444, PA-449)

private struct ChatIsCompactWidthKey: EnvironmentKey {
    static let defaultValue: Bool = false
}

extension EnvironmentValues {
    /// `true` on compact iOS/iPadOS horizontal size classes (iPhone & narrow iPad Split View),
    /// always `false` on regular-width iPad and macOS.
    var chatIsCompactWidth: Bool {
        get { self[ChatIsCompactWidthKey.self] }
        set { self[ChatIsCompactWidthKey.self] = newValue }
    }
}

/// Platform-neutral keyboard navigation actions for the shared chat composer's
/// slash-command picker, `@` file-mention picker, and single-line prompt history.
public enum ChatComposerKeyAction {
    public enum Picker: Sendable {
        case moveUp
        case moveDown
        case confirm
        case dismiss
    }

    public enum History: Sendable {
        case previous
        case next
    }
}

/// Platform-neutral dictation adapter observed by `MacNativeChatView`.
///
/// On macOS, `MacApp` bridges `MacSpeechDictationController` into this object.
/// On iPadOS/iOS, `PocketAgentUI` bridges `OnDeviceSpeechRecognizer` into this object.
@MainActor
public final class ChatDictationBridge: ObservableObject {
    @Published public var isListening: Bool = false
    @Published public var cloudDisclosureMessage: String?
    @Published public var errorMessage: String?
    @Published public var isSupported: Bool = true

    public var onTranscriptUpdate: ((String) -> Void)?

    private var startHandler: (@MainActor (_ allowCloudFallback: Bool) async -> Void)?
    private var stopHandler: (@MainActor () -> Void)?
    private var cancelHandler: (@MainActor () -> Void)?
    private var dismissCloudDisclosureHandler: (@MainActor () -> Void)?

    public init(isSupported: Bool = true) {
        self.isSupported = isSupported
    }

    public func configure(
        isSupported: Bool = true,
        start: @escaping @MainActor (_ allowCloudFallback: Bool) async -> Void,
        stop: @escaping @MainActor () -> Void,
        cancel: @escaping @MainActor () -> Void,
        dismissCloudDisclosure: (@MainActor () -> Void)? = nil
    ) {
        self.isSupported = isSupported
        self.startHandler = start
        self.stopHandler = stop
        self.cancelHandler = cancel
        self.dismissCloudDisclosureHandler = dismissCloudDisclosure
    }

    public func start(allowCloudFallback: Bool = false) async {
        await startHandler?(allowCloudFallback)
    }

    public func stop() {
        stopHandler?()
    }

    public func cancel() {
        cancelHandler?()
    }

    public func dismissCloudDisclosure() {
        cloudDisclosureMessage = nil
        dismissCloudDisclosureHandler?()
    }
}

/// Platform-neutral safety color pill rendered on chat approval cards and browser-help
/// cards in `MacNativeChatView` across both macOS and iPadOS.
public struct ChatHostColorBadgePill: View {
    public let tag: HostColorTag
    public let label: String
    public let isDarkSurface: Bool
    public let compact: Bool

    public init(
        tag: HostColorTag,
        label: String,
        isDarkSurface: Bool = false,
        compact: Bool = false
    ) {
        self.tag = tag
        self.label = label
        self.isDarkSurface = isDarkSurface
        self.compact = compact
    }

    public init(
        badge: HostColorBadgeInfo,
        isDarkSurface: Bool = false,
        compact: Bool = false
    ) {
        self.tag = badge.tag
        self.label = badge.label
        self.isDarkSurface = isDarkSurface
        self.compact = compact
    }

    public var body: some View {
        let unit = isDarkSurface ? tag.darkSurfaceRGBUnit : tag.rgbUnit
        let tint = Color(red: unit.red, green: unit.green, blue: unit.blue)
        HStack(spacing: compact ? 4 : 5) {
            Circle()
                .fill(tint)
                .frame(width: compact ? 6 : 7, height: compact ? 6 : 7)
            Text(label)
                .font(compact ? .caption2.weight(.semibold) : .caption.weight(.semibold))
                .foregroundStyle(tint)
                .lineLimit(1)
        }
        .padding(.horizontal, compact ? 7 : 8)
        .padding(.vertical, compact ? 2 : 3)
        .background(
            tint.opacity(isDarkSurface ? 0.20 : 0.12),
            in: Capsule()
        )
        .overlay(
            Capsule()
                .stroke(tint.opacity(isDarkSurface ? 0.44 : 0.30), lineWidth: 0.75)
        )
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(label), \(tag.accessibilityLabel)")
    }
}

/// Platform hook for presenting in-memory images and diagrams in native Quick Look
/// (`QLPreviewPanel` on macOS via `MacQuickLookPresenter`, `QLPreviewController` on iOS).
@MainActor
public enum ChatPlatformQuickLook {
    public static var presentInlineDataHandler: (
        @MainActor (
            _ data: Data,
            _ filename: String,
            _ mimeType: String,
            _ isLockedProvider: @escaping @MainActor () -> Bool
        ) -> Bool
    )?

    public static var cancelAllHandler: (@MainActor (_ reason: QuickLookCancelReason?) -> Void)?

    @discardableResult
    public static func presentInlineData(
        data: Data,
        filename: String,
        mimeType: String,
        isLockedProvider: @escaping @MainActor () -> Bool
    ) -> Bool {
        if let handler = presentInlineDataHandler {
            return handler(data, filename, mimeType, isLockedProvider)
        }
        return ChatPlatformQuickLookImpl.presentInlineData(
            data: data,
            filename: filename,
            mimeType: mimeType,
            isLockedProvider: isLockedProvider
        )
    }

    public static func cancelAndDismissAll(reason: QuickLookCancelReason? = nil) {
        if let handler = cancelAllHandler {
            handler(reason)
        }
        ChatPlatformQuickLookImpl.cancelAndDismissAll(reason: reason)
    }
}

/// Platform hook allowing `MacApp` to wrap `MacNativeChatView` with `MacDropHostingView`
/// without creating a compile-time dependency from `Sources/PocketAgentUI/SharedChat`
/// back into `MacApp/`.
@MainActor
public enum ChatPlatformDropBridge {
    public static var macWrapContent: (
        @MainActor (
            _ isDropEnabled: Bool,
            _ onDropValidated: @escaping (ValidatedDropBatch) -> Void,
            _ content: AnyView
        ) -> AnyView
    )?
}
