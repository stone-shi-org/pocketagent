#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI
import UniformTypeIdentifiers
import WebKit

// MARK: - macOS Platform Image & Semantic Colors (PA-444)

public typealias ChatPlatformImage = NSImage

extension Image {
    init(chatPlatformImage: ChatPlatformImage) {
        self.init(nsImage: chatPlatformImage)
    }
}

enum ChatPlatformImageOps {
    static func makeImage(cgImage: CGImage, pixelSize: CGSize) -> ChatPlatformImage {
        NSImage(cgImage: cgImage, size: pixelSize)
    }

    nonisolated static func fallbackDecodeCGImage(from rawData: Data) -> CGImage? {
        guard let bitmap = NSBitmapImageRep(data: rawData),
              let cgImage = bitmap.cgImage,
              cgImage.width > 0,
              cgImage.height > 0 else {
            return nil
        }
        return cgImage
    }

    static func cgImage(from image: ChatPlatformImage) -> CGImage? {
        image.cgImage(forProposedRect: nil, context: nil, hints: nil)
    }

    static func applyingLogicalSize(_ size: CGSize, to image: ChatPlatformImage) -> ChatPlatformImage {
        image.size = size
        return image
    }
}

enum ChatPlatformColors {
    static let textBackground = Color(nsColor: .textBackgroundColor)
    static let windowBackground = Color(nsColor: .windowBackgroundColor)
    static let controlBackground = Color(nsColor: .controlBackgroundColor)
    static let separator = Color(nsColor: .separatorColor)
    static let tertiaryLabel = Color(nsColor: .tertiaryLabelColor)
    static let systemRed = Color(nsColor: .systemRed)
    static let systemOrange = Color(nsColor: .systemOrange)
    static let systemGreen = Color(nsColor: .systemGreen)
}

enum ChatPlatformCapabilities {
    static let isTouchPlatform = false
    static let hoverHidesCopyButton = true
    static let minControlSize: CGFloat = 26

    @MainActor
    static let isPhone = false
}

extension View {
    func chatPlatformSyncCompactWidth() -> some View {
        self
    }

    func chatPlatformPopoverOrCompactSheet<Content: View>(
        isPresented: Binding<Bool>,
        isCompactWidth: Bool,
        arrowEdge: Edge = .top,
        @ViewBuilder content: @escaping () -> Content
    ) -> some View {
        self.popover(isPresented: isPresented, arrowEdge: arrowEdge) {
            content()
        }
    }

    func chatPlatformAdaptiveSheetDetents() -> some View {
        self
    }

    func chatPlatformScrollDismissesKeyboardInteractively() -> some View {
        self
    }

    func chatPlatformLinkButtonStyle() -> some View {
        buttonStyle(.link)
    }

    func chatPlatformPointerEffect<S: Shape>(lift: Bool = false, in shape: S) -> some View {
        self
    }

    func chatPlatformFloatingKeyboardLift(composerMaxWidth: CGFloat) -> some View {
        self
    }

    /// No-op on macOS: pointer controls keep their native desktop dimensions.
    func chatPlatformTouchTarget(minWidth: CGFloat = 44, minHeight: CGFloat = 44) -> some View {
        self
    }

    /// No-op on macOS so native text-selection right-click menus (`Copy`, `Look Up`, etc.)
    /// remain completely untouched on selectable transcript/code/prompt text.
    func chatPlatformTouchContextMenu<MenuItems: View>(
        @ViewBuilder menuItems: () -> MenuItems
    ) -> some View {
        self
    }
}

/// On macOS, bottom approval/queue trays render directly without an extra scroll wrapper.
struct ChatPlatformTouchTrayScrollContainer<Content: View>: View {
    let viewportHeight: CGFloat
    @ViewBuilder let content: () -> Content

    var body: some View {
        content()
    }
}

// MARK: - macOS Pasteboard, Cursor, & Text Metrics

@MainActor
enum ChatPlatformClipboard {
    @discardableResult
    static func copy(_ value: String) -> Bool {
        let pb = NSPasteboard.general
        pb.clearContents()
        return pb.setString(value, forType: .string)
    }
}

@MainActor
enum ChatPlatformCursor {
    static func pushPointingHand() {
        NSCursor.pointingHand.push()
    }

    static func pop() {
        NSCursor.pop()
    }
}

enum ChatPlatformTextMetrics {
    static func headlineExceedsWidth(
        lead: String,
        change: String?,
        separator: String,
        availableWidth: CGFloat
    ) -> Bool {
        let bodyFont = NSFont.preferredFont(forTextStyle: .body)
        let regularAttrs: [NSAttributedString.Key: Any] = [.font: bodyFont]
        var totalWidth = (lead as NSString).size(withAttributes: regularAttrs).width
        if let change, !change.isEmpty {
            let semiboldFont = NSFont.systemFont(ofSize: bodyFont.pointSize, weight: .semibold)
            let semiboldAttrs: [NSAttributedString.Key: Any] = [.font: semiboldFont]
            totalWidth += ("\(separator)\(change)" as NSString)
                .size(withAttributes: semiboldAttrs).width
        }
        return totalWidth > availableWidth + 1
    }
}

// MARK: - macOS Open & Save Panels

@MainActor
enum ChatPlatformFilePanels {
    static func presentOpenFiles(
        remaining: Int,
        isLockedProvider: @escaping @MainActor () -> Bool,
        onPicked: @escaping @MainActor ([URL]) -> Void
    ) {
        guard remaining > 0, !isLockedProvider() else { return }
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = true
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        panel.prompt = "Attach"

        if let window = NSApp.keyWindow {
            panel.beginSheetModal(for: window) { response in
                if response == .OK {
                    Task { @MainActor in
                        onPicked(panel.urls)
                    }
                }
            }
        } else {
            panel.begin { response in
                if response == .OK {
                    Task { @MainActor in
                        onPicked(panel.urls)
                    }
                }
            }
        }
    }

    static func presentSaveMarkdown(
        suggestedFilename: String,
        markdown: String,
        isLockedProvider: @escaping @MainActor () -> Bool,
        onResult: @escaping @MainActor (Result<String, Error>) -> Void
    ) {
        guard !isLockedProvider() else { return }
        let panel = NSSavePanel()
        panel.nameFieldStringValue = suggestedFilename
        panel.canCreateDirectories = true
        panel.isExtensionHidden = false
        panel.allowedContentTypes = [.plainText]

        let writeMarkdown: @MainActor (URL?) -> Void = { url in
            guard let url, !isLockedProvider() else { return }
            do {
                try Data(markdown.utf8).write(to: url, options: [.atomic])
                onResult(.success(url.lastPathComponent))
            } catch {
                onResult(.failure(error))
            }
        }

        if let window = NSApp.keyWindow {
            panel.beginSheetModal(for: window) { response in
                Task { @MainActor in
                    writeMarkdown(response == .OK ? panel.url : nil)
                }
            }
        } else {
            panel.begin { response in
                Task { @MainActor in
                    writeMarkdown(response == .OK ? panel.url : nil)
                }
            }
        }
    }

    /// No-op on macOS: `NSOpenPanel` returns user-owned file URLs directly (never temp copies).
    nonisolated static func cleanupTemporaryPickedFile(at url: URL) {}

    /// No-op on macOS: `NSSavePanel` writes directly to the user-selected destination.
    static func wipeAllTemporaryFiles() {}
}

// MARK: - macOS Glass Surfaces (PA-436 / PA-438)

/// Single-layer back panel behind docked pinned prompts (PA-438 Liquid Glass exception
/// on macOS 26, `.regularMaterial` on macOS 14/15, opaque `windowBackgroundColor`
/// under Reduce Transparency).
struct ChatDockedMaterialBackPanel: View {
    let reduceTransparency: Bool
    let isIncreaseContrast: Bool
    let colorScheme: ColorScheme

    var body: some View {
        if reduceTransparency {
            ChatPlatformColors.windowBackground
                .overlay(alignment: .bottom) {
                    Rectangle()
                        .fill(ChatPlatformColors.separator.opacity(isIncreaseContrast ? 0.95 : 0.65))
                        .frame(height: isIncreaseContrast ? 1.25 : 0.75)
                }
        } else {
            #if compiler(>=6.2)
            if #available(macOS 26, *) {
                Color.clear
                    .glassEffect(.regular, in: Rectangle())
                    .overlay(
                        ChatPlatformColors.textBackground
                            .opacity(
                                isIncreaseContrast
                                    ? (colorScheme == .dark ? 0.42 : 0.52)
                                    : (colorScheme == .dark ? 0.16 : 0.22)
                            )
                    )
                    .overlay(alignment: .bottom) {
                        Rectangle()
                            .fill(ChatPlatformColors.separator.opacity(isIncreaseContrast ? 0.95 : 0.55))
                            .frame(height: isIncreaseContrast ? 1.25 : 0.75)
                    }
            } else {
                standardMaterial
            }
            #else
            standardMaterial
            #endif
        }
    }

    private var standardMaterial: some View {
        Rectangle()
            .fill(.regularMaterial)
            .overlay(alignment: .bottom) {
                Rectangle()
                    .fill(ChatPlatformColors.separator.opacity(isIncreaseContrast ? 0.95 : 0.55))
                    .frame(height: isIncreaseContrast ? 1.25 : 0.75)
            }
    }
}

struct ChatFloatingComposerSurface: View {
    let shape: RoundedRectangle
    let reduceTransparency: Bool

    var body: some View {
        if reduceTransparency {
            shape.fill(ChatPlatformColors.controlBackground)
        } else {
            #if compiler(>=6.2)
            if #available(macOS 26, *) {
                Color.clear
                    .glassEffect(.regular, in: shape)
            } else {
                shape.fill(.regularMaterial)
            }
            #else
            shape.fill(.regularMaterial)
            #endif
        }
    }
}

struct ChatFloatingCapsuleSurface: View {
    let reduceTransparency: Bool

    var body: some View {
        if reduceTransparency {
            Capsule().fill(ChatPlatformColors.controlBackground)
        } else {
            #if compiler(>=6.2)
            if #available(macOS 26, *) {
                Color.clear
                    .glassEffect(.regular, in: Capsule())
            } else {
                Capsule().fill(.regularMaterial)
            }
            #else
            Capsule().fill(.regularMaterial)
            #endif
        }
    }
}

// MARK: - macOS Drop Container

struct ChatPlatformDropContainer<Content: View>: View {
    let isDropEnabled: Bool
    let onDropValidated: (ValidatedDropBatch) -> Void
    @ViewBuilder let content: () -> Content

    var body: some View {
        if let wrapper = ChatPlatformDropBridge.macWrapContent {
            wrapper(isDropEnabled, onDropValidated, AnyView(content()))
        } else {
            content()
        }
    }
}

// MARK: - macOS Quick Look Fallback

@MainActor
enum ChatPlatformQuickLookImpl {
    static func presentInlineData(
        data: Data,
        filename: String,
        mimeType: String,
        isLockedProvider: @escaping @MainActor () -> Bool
    ) -> Bool {
        // `MacApp` registers `MacQuickLookPresenter.shared.presentInlineData` on
        // `ChatPlatformQuickLook.presentInlineDataHandler` at launch.
        false
    }

    static func cancelAndDismissAll(reason: QuickLookCancelReason?) {}
}

// MARK: - macOS Composer Text Input & Keyboard Monitor

struct ChatPlatformComposerTextInput: View {
    let placeholder: String
    @Binding var text: String
    let isDisabled: Bool
    let isLocked: Bool
    var isFocused: FocusState<Bool>.Binding
    let isSlashPickerOpen: Bool
    let isMentionPickerOpen: Bool
    let onSubmit: @MainActor () -> Void
    let onSlashKey: @MainActor (ChatComposerKeyAction.Picker) -> Bool
    let onMentionKey: @MainActor (ChatComposerKeyAction.Picker) -> Bool
    let onHistoryKey: @MainActor (ChatComposerKeyAction.History) -> Bool

    var body: some View {
        TextField(
            placeholder,
            text: $text,
            axis: .vertical
        )
        .textFieldStyle(.plain)
        .lineLimit(1...6)
        .font(.body)
        .focused(isFocused)
        .disabled(isDisabled)
        .onSubmit {
            onSubmit()
        }
        .accessibilityIdentifier("macNativeChat.composerInput")
    }
}

/// Zero-layout `NSViewRepresentable` that intercepts key-down events strictly while its
/// hosting window is key, no sheet is attached, App Lock is inactive, and no CJK IME
/// composition (`hasMarkedText()`) is in progress.
///
/// Swift 6 concurrency safety: `NSEvent` is non-`Sendable`, so only a `Bool` (`consumed`)
/// ever crosses out of `MainActor.assumeIsolated`.
struct ChatPlatformComposerKeyMonitor: NSViewRepresentable {
    let isLocked: Bool
    let isComposerFocused: Bool
    let isSlashPickerOpen: Bool
    let isMentionPickerOpen: Bool
    let onSlashKey: @MainActor (ChatComposerKeyAction.Picker) -> Bool
    let onMentionKey: @MainActor (ChatComposerKeyAction.Picker) -> Bool
    let onHistoryKey: @MainActor (ChatComposerKeyAction.History) -> Bool

    func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    func makeNSView(context: Context) -> ObserverNSView {
        let view = ObserverNSView()
        let coordinator = context.coordinator
        view.onWindowChanged = { [weak coordinator] window in
            coordinator?.attach(to: window)
        }
        return view
    }

    func updateNSView(_ nsView: ObserverNSView, context: Context) {
        context.coordinator.parent = self
        if let window = nsView.window {
            context.coordinator.attach(to: window)
        }
    }

    static func dismantleNSView(_ nsView: ObserverNSView, coordinator: Coordinator) {
        nsView.onWindowChanged = nil
        coordinator.detach()
    }

    @MainActor
    final class ObserverNSView: NSView {
        var onWindowChanged: (@MainActor (NSWindow?) -> Void)?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            onWindowChanged?(window)
        }
    }

    @MainActor
    final class Coordinator {
        var parent: ChatPlatformComposerKeyMonitor
        private weak var attachedWindow: NSWindow?
        nonisolated(unsafe) private var keyMonitor: Any?

        init(parent: ChatPlatformComposerKeyMonitor) {
            self.parent = parent
        }

        deinit {
            if let monitor = keyMonitor {
                NSEvent.removeMonitor(monitor)
            }
        }

        func attach(to window: NSWindow?) {
            guard attachedWindow !== window else { return }
            detach()
            guard let window else { return }
            attachedWindow = window
            keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
                let consumed = MainActor.assumeIsolated { () -> Bool in
                    self?.handleKeyDown(
                        keyCode: event.keyCode,
                        modifiers: event.modifierFlags
                    ) ?? false
                }
                return consumed ? nil : event
            }
        }

        func detach() {
            if let monitor = keyMonitor {
                NSEvent.removeMonitor(monitor)
                keyMonitor = nil
            }
            attachedWindow = nil
        }

        private func handleKeyDown(keyCode: UInt16, modifiers: NSEvent.ModifierFlags) -> Bool {
            guard parent.isComposerFocused,
                  !parent.isLocked,
                  let win = attachedWindow,
                  win.isKeyWindow,
                  win.attachedSheet == nil else {
                return false
            }

            // Act strictly while the composer's own text input holds focus and is not
            // composing CJK / dead-key IME marked text (never hijack sidebar search or
            // approval question text fields).
            guard let textView = win.firstResponder as? NSTextView else {
                return false
            }
            if textView.hasMarkedText() {
                return false
            }

            let relevantMods = modifiers.intersection([.command, .control, .option, .shift])
            if !relevantMods.isEmpty {
                return false
            }

            if parent.isSlashPickerOpen {
                switch keyCode {
                case 126: // Up arrow
                    return parent.onSlashKey(.moveUp)
                case 125: // Down arrow
                    return parent.onSlashKey(.moveDown)
                case 36, 76, 48: // Return, Keypad Enter, Tab
                    return parent.onSlashKey(.confirm)
                case 53: // Escape
                    return parent.onSlashKey(.dismiss)
                default:
                    return false
                }
            }

            if parent.isMentionPickerOpen {
                switch keyCode {
                case 126: // Up arrow
                    return parent.onMentionKey(.moveUp)
                case 125: // Down arrow
                    return parent.onMentionKey(.moveDown)
                case 36, 76, 48: // Return, Keypad Enter, Tab
                    return parent.onMentionKey(.confirm)
                case 53: // Escape
                    return parent.onMentionKey(.dismiss)
                default:
                    return false
                }
            }

            // Prompt history (Up/Down) strictly when text is single-line or empty.
            if keyCode == 126 || keyCode == 125 {
                let currentText = textView.string
                if currentText.contains("\n") {
                    return false
                }
                return parent.onHistoryKey(keyCode == 126 ? .previous : .next)
            }
            return false
        }
    }
}

// MARK: - macOS NSScrollView Position Tracker (Shared by Chat & Notes Tabs, PA-437)

/// Lightweight AppKit bridge placed in `.background(...)` inside a SwiftUI `ScrollView`'s
/// content view so switching session tabs preserves exact vertical scroll offset and
/// pinned-to-bottom state across both connected and LRU-evicted tabs (PA-437).
public struct MacScrollViewPositionTracker: NSViewRepresentable {
    public let tabID: String
    public let initialScrollState: MacTabScrollState?
    public let isContentReady: Bool
    public let hasActiveJumpTarget: Bool
    public var scrollToBottomTrigger: UInt64 = 0
    public var reduceMotion: Bool = false
    public var isTabBarVisible: Bool = false
    public let onScrollStateChanged: (MacTabScrollState) -> Void

    public init(
        tabID: String,
        initialScrollState: MacTabScrollState?,
        isContentReady: Bool,
        hasActiveJumpTarget: Bool,
        scrollToBottomTrigger: UInt64 = 0,
        reduceMotion: Bool = false,
        isTabBarVisible: Bool = false,
        onScrollStateChanged: @escaping (MacTabScrollState) -> Void
    ) {
        self.tabID = tabID
        self.initialScrollState = initialScrollState
        self.isContentReady = isContentReady
        self.hasActiveJumpTarget = hasActiveJumpTarget
        self.scrollToBottomTrigger = scrollToBottomTrigger
        self.reduceMotion = reduceMotion
        self.isTabBarVisible = isTabBarVisible
        self.onScrollStateChanged = onScrollStateChanged
    }

    public func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    public func makeNSView(context: Context) -> ObserverNSView {
        let view = ObserverNSView()
        let coordinator = context.coordinator
        view.onAttachedToSuperview = { [weak coordinator, weak view] in
            guard let view else { return }
            coordinator?.attachIfNeeded(to: view)
        }
        return view
    }

    public func updateNSView(_ nsView: ObserverNSView, context: Context) {
        context.coordinator.parent = self
        context.coordinator.attachIfNeeded(to: nsView)
        context.coordinator.handleScrollToBottomTriggerIfNeeded()
        context.coordinator.restoreIfReady()
    }

    public static func dismantleNSView(_ nsView: ObserverNSView, coordinator: Coordinator) {
        nsView.onAttachedToSuperview = nil
        coordinator.detach()
    }

    @MainActor
    public final class ObserverNSView: NSView {
        var onAttachedToSuperview: (@MainActor () -> Void)?

        public override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            onAttachedToSuperview?()
        }

        public override func viewDidMoveToSuperview() {
            super.viewDidMoveToSuperview()
            onAttachedToSuperview?()
        }
    }

    @MainActor
    public final class Coordinator {
        var parent: MacScrollViewPositionTracker
        private weak var scrollView: NSScrollView?
        private var lastTrackedTabID: String?
        private var lastScrollToBottomTrigger: UInt64
        private var hasRestoredCurrentTab = false
        private var isApplyingProgrammaticScroll = false
        private var suppressUnpinUntil: Date = .distantPast
        private var restoreAttempts = 0
        nonisolated(unsafe) private var boundsObserver: NSObjectProtocol?

        init(parent: MacScrollViewPositionTracker) {
            self.parent = parent
            self.lastTrackedTabID = parent.tabID
            self.lastScrollToBottomTrigger = parent.scrollToBottomTrigger
        }

        deinit {
            if let boundsObserver {
                NotificationCenter.default.removeObserver(boundsObserver)
            }
        }

        func attachIfNeeded(to view: NSView) {
            if lastTrackedTabID != parent.tabID {
                lastTrackedTabID = parent.tabID
                hasRestoredCurrentTab = false
                restoreAttempts = 0
            }
            guard let found = view.enclosingScrollView else { return }
            if scrollView === found {
                restoreIfReady()
                return
            }
            detach()
            scrollView = found
            found.contentView.postsBoundsChangedNotifications = true
            boundsObserver = NotificationCenter.default.addObserver(
                forName: NSView.boundsDidChangeNotification,
                object: found.contentView,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.handleBoundsChanged()
                }
            }
            restoreIfReady()
        }

        func detach() {
            if let boundsObserver {
                NotificationCenter.default.removeObserver(boundsObserver)
                self.boundsObserver = nil
            }
            scrollView = nil
        }

        func restoreIfReady() {
            guard !hasRestoredCurrentTab,
                  parent.isContentReady,
                  !parent.hasActiveJumpTarget,
                  let scrollView else {
                return
            }
            guard let saved = parent.initialScrollState,
                  !saved.isPinnedToBottom,
                  let savedTop = saved.scrollOffsetY else {
                hasRestoredCurrentTab = true
                return
            }
            guard let docView = scrollView.documentView else { return }
            let viewportHeight = Double(scrollView.contentView.bounds.height)
            let docHeight = Double(docView.frame.height)
            let maxOffset = max(0, docHeight - viewportHeight)
            if maxOffset < 4 && restoreAttempts < 8 {
                restoreAttempts += 1
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.03) { [weak self] in
                    self?.restoreIfReady()
                }
                return
            }
            hasRestoredCurrentTab = true
            guard maxOffset > 0 else { return }
            let clampedTop = min(max(0, savedTop), maxOffset)
            let targetOriginY = docView.isFlipped ? clampedTop : max(0, maxOffset - clampedTop)
            isApplyingProgrammaticScroll = true
            scrollView.contentView.scroll(to: NSPoint(
                x: scrollView.contentView.bounds.origin.x,
                y: CGFloat(targetOriginY)
            ))
            scrollView.reflectScrolledClipView(scrollView.contentView)
            DispatchQueue.main.async { [weak self] in
                self?.isApplyingProgrammaticScroll = false
            }
        }

        func handleScrollToBottomTriggerIfNeeded() {
            guard parent.scrollToBottomTrigger != lastScrollToBottomTrigger else { return }
            lastScrollToBottomTrigger = parent.scrollToBottomTrigger
            suppressUnpinUntil = Date().addingTimeInterval(parent.reduceMotion ? 0.12 : 0.38)
            guard let scrollView, let docView = scrollView.documentView else { return }
            let viewportHeight = Double(scrollView.contentView.bounds.height)
            let docHeight = Double(docView.frame.height)
            let maxOffset = max(0, docHeight - viewportHeight)
            parent.onScrollStateChanged(MacTabScrollState(
                scrollOffsetY: maxOffset,
                isPinnedToBottom: true
            ))
        }

        private func handleBoundsChanged() {
            guard !isApplyingProgrammaticScroll,
                  parent.isContentReady,
                  let scrollView,
                  let docView = scrollView.documentView else {
                return
            }
            let viewportHeight = Double(scrollView.contentView.bounds.height)
            let docHeight = Double(docView.frame.height)
            let maxOffset = max(0, docHeight - viewportHeight)
            let originY = Double(scrollView.contentView.bounds.origin.y)
            let distanceFromTop: Double
            let distanceFromBottom: Double
            if docView.isFlipped {
                distanceFromTop = max(0, originY)
                distanceFromBottom = max(0, maxOffset - originY)
            } else {
                distanceFromTop = max(0, maxOffset - originY)
                distanceFromBottom = max(0, originY)
            }
            let pinnedToBottom = NativeChatLatestScrollPolicy.isPinnedToBottom(
                documentHeight: docHeight,
                viewportHeight: viewportHeight,
                distanceFromBottom: distanceFromBottom
            )
            if !pinnedToBottom && Date() < suppressUnpinUntil {
                return
            }
            parent.onScrollStateChanged(MacTabScrollState(
                scrollOffsetY: distanceFromTop,
                isPinnedToBottom: pinnedToBottom
            ))
        }
    }
}

typealias ChatPlatformScrollTracker = MacScrollViewPositionTracker

// MARK: - macOS Window Size Observer (PA-430, PA-449)

struct ChatPlatformWindowHeightReader: NSViewRepresentable {
    let onSizeChange: (CGSize) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onSizeChange: onSizeChange)
    }

    func makeNSView(context: Context) -> ObserverView {
        let view = ObserverView()
        view.coordinator = context.coordinator
        return view
    }

    func updateNSView(_ nsView: ObserverView, context: Context) {
        context.coordinator.onSizeChange = onSizeChange
        context.coordinator.attach(to: nsView.window)
    }

    static func dismantleNSView(_ nsView: ObserverView, coordinator: Coordinator) {
        coordinator.detach()
    }

    @MainActor
    final class Coordinator: NSObject {
        var onSizeChange: (CGSize) -> Void
        private weak var observedWindow: NSWindow?
        private var lastReportedSize: CGSize = .zero

        init(onSizeChange: @escaping (CGSize) -> Void) {
            self.onSizeChange = onSizeChange
        }

        func attach(to window: NSWindow?) {
            guard observedWindow !== window else {
                reportIfNeeded()
                return
            }
            detach()
            guard let window else { return }
            observedWindow = window
            NotificationCenter.default.addObserver(
                self,
                selector: #selector(handleWindowResize(_:)),
                name: NSWindow.didResizeNotification,
                object: window
            )
            reportIfNeeded()
        }

        func detach() {
            if let observedWindow {
                NotificationCenter.default.removeObserver(
                    self,
                    name: NSWindow.didResizeNotification,
                    object: observedWindow
                )
            }
            observedWindow = nil
        }

        @objc private func handleWindowResize(_ notification: Notification) {
            reportIfNeeded()
        }

        private func reportIfNeeded() {
            guard let window = observedWindow else { return }
            let rawSize = (window.contentLayoutRect.width > 0 && window.contentLayoutRect.height > 0)
                ? window.contentLayoutRect.size
                : window.frame.size
            guard rawSize.width.isFinite, rawSize.height.isFinite,
                  rawSize.width > 0, rawSize.height > 0,
                  abs(rawSize.width - lastReportedSize.width) > 0.5
                    || abs(rawSize.height - lastReportedSize.height) > 0.5 else { return }
            lastReportedSize = rawSize
            Task { @MainActor [weak self] in
                self?.onSizeChange(rawSize)
            }
        }
    }

    final class ObserverView: NSView {
        weak var coordinator: Coordinator?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            coordinator?.attach(to: window)
        }
    }
}

// MARK: - macOS Sandboxed Off-Screen WKWebView Host (Mermaid & KaTeX)

@MainActor
final class ChatPlatformRichWebHost {
    private var hostWindow: NSWindow?
    private(set) var webView: WKWebView?

    func attach(webView: WKWebView) {
        teardown()
        webView.setValue(false, forKey: "drawsBackground")
        webView.underPageBackgroundColor = .clear

        let window = NSWindow(
            contentRect: NSRect(x: -10_000, y: -10_000, width: 680, height: 800),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        window.isReleasedWhenClosed = false
        window.isOpaque = false
        window.backgroundColor = .clear
        window.alphaValue = 0.0
        window.ignoresMouseEvents = true
        window.sharingType = .none
        window.contentView = webView
        window.orderOut(nil)

        self.hostWindow = window
        self.webView = webView
    }

    func resize(width: CGFloat, height: CGFloat) {
        guard let webView else { return }
        webView.frame = CGRect(x: 0, y: 0, width: width, height: height)
        hostWindow?.setContentSize(NSSize(width: width, height: height))
        webView.layoutSubtreeIfNeeded()
    }

    func takeSnapshot(clampedW: Double, clampedH: Double) async -> ChatPlatformImage? {
        guard let webView else { return nil }
        let snapConfig = WKSnapshotConfiguration()
        snapConfig.rect = CGRect(x: 0, y: 0, width: clampedW, height: clampedH)
        snapConfig.snapshotWidth = NSNumber(value: clampedW * 2.0)

        let imageBox: RichRendererMainActorBox<NSImage?> = await withCheckedContinuation { cont in
            webView.takeSnapshot(with: snapConfig) { image, _ in
                cont.resume(returning: RichRendererMainActorBox(value: image))
            }
        }
        guard let rawImage = imageBox.value else { return nil }
        rawImage.size = CGSize(width: clampedW, height: clampedH)
        return rawImage
    }

    func teardown() {
        if let webView {
            webView.stopLoading()
            webView.navigationDelegate = nil
            webView.uiDelegate = nil
            webView.configuration.userContentController.removeAllContentRuleLists()
            webView.configuration.userContentController.removeAllUserScripts()
            webView.removeFromSuperview()
        }
        hostWindow?.contentView = nil
        hostWindow?.orderOut(nil)
        hostWindow?.close()
        hostWindow = nil
        webView = nil
    }
}
#endif
