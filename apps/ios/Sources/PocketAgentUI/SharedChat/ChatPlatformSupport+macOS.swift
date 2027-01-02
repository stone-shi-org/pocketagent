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

// MARK: - macOS Composer Text Input & Keyboard Monitor (PA-460 Inline Ghost Autocomplete)

struct ChatPlatformComposerTextInput: View {
    let placeholder: String
    @Binding var text: String
    let inlineCompletion: NativeInlineCompletion?
    let isDisabled: Bool
    let isLocked: Bool
    var isFocused: FocusState<Bool>.Binding
    let isSlashPickerOpen: Bool
    let isMentionPickerOpen: Bool
    let isHistoryPickerOpen: Bool
    let isInHistoryRecall: Bool
    let onSubmit: @MainActor () -> Void
    let onSlashKey: @MainActor (ChatComposerKeyAction.Picker) -> Bool
    let onMentionKey: @MainActor (ChatComposerKeyAction.Picker) -> Bool
    let onHistoryKey: @MainActor (ChatComposerKeyAction.History) -> Bool
    let onCompletionKey: @MainActor (NativeInlineCompletionKeyAction) -> Bool
    let onSelectionAndCompositionChanged: @MainActor (NativeInlineCompletionCaret, Bool) -> Void

    @State private var measuredHeight: CGFloat = 24

    private static let minInputHeight: CGFloat = 24
    private static let maxInputHeight: CGFloat = 148

    var body: some View {
        ZStack(alignment: .topLeading) {
            if text.isEmpty && inlineCompletion == nil {
                Text(placeholder)
                    .font(.body)
                    .foregroundStyle(ChatPlatformColors.tertiaryLabel)
                    .padding(.vertical, 2)
                    .padding(.horizontal, 2)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }

            MacComposerNSTextViewWrapper(
                placeholder: placeholder,
                text: $text,
                inlineCompletion: inlineCompletion,
                measuredHeight: $measuredHeight,
                isDisabled: isDisabled,
                isLocked: isLocked,
                isSlashPickerOpen: isSlashPickerOpen,
                isMentionPickerOpen: isMentionPickerOpen,
                isHistoryPickerOpen: isHistoryPickerOpen,
                isInHistoryRecall: isInHistoryRecall,
                minHeight: Self.minInputHeight,
                maxHeight: Self.maxInputHeight,
                onFocusChanged: { focused in
                    if isFocused.wrappedValue != focused {
                        isFocused.wrappedValue = focused
                    }
                },
                onSubmit: onSubmit,
                onSlashKey: onSlashKey,
                onMentionKey: onMentionKey,
                onHistoryKey: onHistoryKey,
                onCompletionKey: onCompletionKey,
                onSelectionAndCompositionChanged: onSelectionAndCompositionChanged
            )
            .frame(height: max(Self.minInputHeight, min(Self.maxInputHeight, measuredHeight)))
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("macNativeChat.composerInput")
    }
}

/// AppKit `NSScrollView` + `NSTextView` with a synchronized transparent mirror `NSTextView`
/// for pixel-aligned inline ghost-text autocomplete on macOS (PA-460).
/// Keeps `textStorage`, undo stack, and CJK / dead-key IME (`hasMarkedText()`) untouched.
private struct MacComposerNSTextViewWrapper: NSViewRepresentable {
    let placeholder: String
    @Binding var text: String
    let inlineCompletion: NativeInlineCompletion?
    @Binding var measuredHeight: CGFloat
    let isDisabled: Bool
    let isLocked: Bool
    let isSlashPickerOpen: Bool
    let isMentionPickerOpen: Bool
    let isHistoryPickerOpen: Bool
    let isInHistoryRecall: Bool
    let minHeight: CGFloat
    let maxHeight: CGFloat
    let onFocusChanged: @MainActor (Bool) -> Void
    let onSubmit: @MainActor () -> Void
    let onSlashKey: @MainActor (ChatComposerKeyAction.Picker) -> Bool
    let onMentionKey: @MainActor (ChatComposerKeyAction.Picker) -> Bool
    let onHistoryKey: @MainActor (ChatComposerKeyAction.History) -> Bool
    let onCompletionKey: @MainActor (NativeInlineCompletionKeyAction) -> Bool
    let onSelectionAndCompositionChanged: @MainActor (NativeInlineCompletionCaret, Bool) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    func makeNSView(context: Context) -> ComposerContainerNSView {
        let container = ComposerContainerNSView()
        let tv = container.textView
        let mirror = container.ghostMirrorTextView

        let bodyFont = NSFont.preferredFont(forTextStyle: .body)
        for view in [mirror, tv] {
            view.drawsBackground = false
            view.backgroundColor = .clear
            view.font = bodyFont
            view.textContainerInset = NSSize(width: 0, height: 2)
            view.textContainer?.lineFragmentPadding = 2
            view.textContainer?.containerSize = NSSize(width: 240, height: CGFloat.greatestFiniteMagnitude)
            view.textContainer?.widthTracksTextView = true
            view.minSize = NSSize(width: 0, height: minHeight)
            view.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
            view.isHorizontallyResizable = false
            view.isVerticallyResizable = true
            view.autoresizingMask = [.width]
            view.isRichText = false
        }

        mirror.isEditable = false
        mirror.isSelectable = false
        mirror.setAccessibilityElement(false)

        tv.textColor = .labelColor
        tv.insertionPointColor = .labelColor
        tv.allowsUndo = true
        tv.isAutomaticQuoteSubstitutionEnabled = false
        tv.isAutomaticDashSubstitutionEnabled = false
        tv.isAutomaticTextReplacementEnabled = false
        tv.isAutomaticSpellingCorrectionEnabled = false
        tv.setAccessibilityLabel(placeholder.isEmpty ? "Message" : placeholder)
        tv.setAccessibilityIdentifier("macNativeChat.composerTextView")
        tv.delegate = context.coordinator
        tv.coordinator = context.coordinator
        tv.string = text
        tv.isEditable = !isDisabled && !isLocked
        tv.isSelectable = !isDisabled && !isLocked

        container.coordinator = context.coordinator
        context.coordinator.attachScrollObserver(to: container)
        context.coordinator.syncGhostMirror(for: container, text: text, completion: inlineCompletion)
        return container
    }

    func updateNSView(_ nsView: ComposerContainerNSView, context: Context) {
        context.coordinator.parent = self
        nsView.coordinator = context.coordinator
        let tv = nsView.textView
        tv.coordinator = context.coordinator

        let desiredLabel = placeholder.isEmpty ? "Message" : placeholder
        if tv.accessibilityLabel() != desiredLabel {
            tv.setAccessibilityLabel(desiredLabel)
        }
        let canEdit = !isDisabled && !isLocked
        if tv.isEditable != canEdit {
            tv.isEditable = canEdit
            tv.isSelectable = canEdit
        }
        if !canEdit, let win = tv.window, win.firstResponder === tv {
            win.makeFirstResponder(nil)
        }
        // Never overwrite text while CJK / dead-key IME has active marked text.
        if !tv.hasMarkedText() && tv.string != text {
            tv.string = text
            let endPos = (text as NSString).length
            tv.setSelectedRange(NSRange(location: endPos, length: 0))
            let coordinator = context.coordinator
            Task { @MainActor [weak tv, weak coordinator] in
                guard let tv else { return }
                coordinator?.reportSelectionAndComposition(for: tv)
            }
        }
        context.coordinator.syncGhostMirror(for: nsView, text: text, completion: inlineCompletion)
        context.coordinator.recalculateHeightIfNeeded(for: nsView)
    }

    static func dismantleNSView(_ nsView: ComposerContainerNSView, coordinator: Coordinator) {
        coordinator.detachScrollObserver()
    }

    @MainActor
    final class ComposerContainerNSView: NSView {
        let mirrorScrollView = NSScrollView()
        let ghostMirrorTextView = NSTextView()
        let scrollView = NSScrollView()
        let textView = ComposerNSTextView()
        weak var coordinator: Coordinator?

        override init(frame frameRect: NSRect) {
            super.init(frame: frameRect)
            wantsLayer = true

            for sv in [mirrorScrollView, scrollView] {
                sv.drawsBackground = false
                sv.backgroundColor = .clear
                sv.borderType = .noBorder
                sv.hasHorizontalScroller = false
                sv.hasVerticalScroller = false
                sv.autohidesScrollers = true
            }

            mirrorScrollView.documentView = ghostMirrorTextView
            scrollView.documentView = textView

            addSubview(mirrorScrollView)
            addSubview(scrollView)
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) {
            fatalError("init(coder:) has not been implemented")
        }

        override func layout() {
            super.layout()
            mirrorScrollView.frame = bounds
            scrollView.frame = bounds
            let width = max(1, bounds.width)
            ghostMirrorTextView.frame.size.width = width
            textView.frame.size.width = width
            ghostMirrorTextView.textContainer?.containerSize = NSSize(
                width: width,
                height: CGFloat.greatestFiniteMagnitude
            )
            textView.textContainer?.containerSize = NSSize(
                width: width,
                height: CGFloat.greatestFiniteMagnitude
            )
            syncMirrorScrollOrigin()
            coordinator?.recalculateHeightIfNeeded(for: self)
        }

        func syncMirrorScrollOrigin() {
            let origin = scrollView.contentView.bounds.origin
            if mirrorScrollView.contentView.bounds.origin != origin {
                mirrorScrollView.contentView.scroll(to: origin)
                mirrorScrollView.reflectScrolledClipView(mirrorScrollView.contentView)
            }
        }
    }

    @MainActor
    final class ComposerNSTextView: NSTextView {
        weak var coordinator: Coordinator?

        override func becomeFirstResponder() -> Bool {
            let result = super.becomeFirstResponder()
            if result {
                coordinator?.handleFocusChanged(true, textView: self)
            }
            return result
        }

        override func resignFirstResponder() -> Bool {
            let result = super.resignFirstResponder()
            if result {
                coordinator?.handleFocusChanged(false, textView: self)
            }
            return result
        }

        override func keyDown(with event: NSEvent) {
            guard let coordinator,
                  !hasMarkedText(),
                  !coordinator.parent.isLocked,
                  !coordinator.parent.isDisabled else {
                super.keyDown(with: event)
                return
            }

            let keyCode = event.keyCode
            let mods = event.modifierFlags.intersection([.command, .control, .option, .shift])

            // 1. Slash / Mention picker keyboard navigation.
            if mods.isEmpty && coordinator.parent.isSlashPickerOpen {
                switch keyCode {
                case 126: // Up
                    if coordinator.parent.onSlashKey(.moveUp) { return }
                case 125: // Down
                    if coordinator.parent.onSlashKey(.moveDown) { return }
                case 36, 76, 48: // Return, Keypad Enter, Tab
                    if coordinator.parent.onSlashKey(.confirm) { return }
                case 53: // Escape
                    if coordinator.parent.onSlashKey(.dismiss) { return }
                default:
                    break
                }
            }

            if mods.isEmpty && coordinator.parent.isMentionPickerOpen {
                switch keyCode {
                case 126:
                    if coordinator.parent.onMentionKey(.moveUp) { return }
                case 125:
                    if coordinator.parent.onMentionKey(.moveDown) { return }
                case 36, 76, 48:
                    if coordinator.parent.onMentionKey(.confirm) { return }
                case 53:
                    if coordinator.parent.onMentionKey(.dismiss) { return }
                default:
                    break
                }
            }

            // 2. Return sends; Shift+Return inserts newline.
            if keyCode == 36 || keyCode == 76 {
                if mods.isEmpty {
                    coordinator.parent.onSubmit()
                    return
                }
                if mods == [.shift] {
                    super.keyDown(with: event)
                    return
                }
            }

            // 3. Inline ghost-text completion bindings (`Tab`, `Ctrl+→`, `Option+→`, empty-box `→`, `Esc`).
            if let completion = coordinator.parent.inlineCompletion,
               !coordinator.parent.isSlashPickerOpen,
               !coordinator.parent.isMentionPickerOpen,
               !coordinator.parent.isHistoryPickerOpen {
                let mappedKey: NativeInlineCompletionKey
                switch keyCode {
                case 48: mappedKey = .tab
                case 124: mappedKey = .arrowRight
                case 53: mappedKey = .escape
                default: mappedKey = .other
                }
                if mappedKey != .other {
                    let keyEvent = NativeInlineCompletionKeyEvent(
                        key: mappedKey,
                        shift: mods.contains(.shift),
                        control: mods.contains(.control),
                        option: mods.contains(.option),
                        command: mods.contains(.command)
                    )
                    if let action = NativeInlineCompletionResolver.resolveKeyAction(
                        event: keyEvent,
                        text: self.string,
                        completion: completion,
                        pickerOpen: coordinator.parent.isSlashPickerOpen,
                        mentionOpen: coordinator.parent.isMentionPickerOpen,
                        historyPickerOpen: coordinator.parent.isHistoryPickerOpen,
                        inHistoryRecall: coordinator.parent.isInHistoryRecall
                    ), coordinator.parent.onCompletionKey(action) {
                        return
                    }
                }
            }

            // 4. Single-line prompt history recall (`↑`/`↓`).
            if mods.isEmpty && (keyCode == 126 || keyCode == 125) && !self.string.contains("\n") {
                if coordinator.parent.onHistoryKey(keyCode == 126 ? .previous : .next) {
                    return
                }
            }

            super.keyDown(with: event)
        }
    }

    @MainActor
    final class Coordinator: NSObject, NSTextViewDelegate {
        var parent: MacComposerNSTextViewWrapper
        private var lastReportedHeight: CGFloat = 0
        private var lastMirrorKey: String = ""
        nonisolated(unsafe) private var boundsObserver: NSObjectProtocol?

        init(parent: MacComposerNSTextViewWrapper) {
            self.parent = parent
        }

        deinit {
            if let boundsObserver {
                NotificationCenter.default.removeObserver(boundsObserver)
            }
        }

        func attachScrollObserver(to container: ComposerContainerNSView) {
            detachScrollObserver()
            container.scrollView.contentView.postsBoundsChangedNotifications = true
            boundsObserver = NotificationCenter.default.addObserver(
                forName: NSView.boundsDidChangeNotification,
                object: container.scrollView.contentView,
                queue: .main
            ) { [weak container] _ in
                Task { @MainActor [weak container] in
                    container?.syncMirrorScrollOrigin()
                }
            }
        }

        func detachScrollObserver() {
            if let boundsObserver {
                NotificationCenter.default.removeObserver(boundsObserver)
                self.boundsObserver = nil
            }
        }

        func handleFocusChanged(_ focused: Bool, textView: NSTextView) {
            parent.onFocusChanged(focused)
            if focused {
                reportSelectionAndComposition(for: textView)
            }
        }

        func textDidChange(_ notification: Notification) {
            guard let tv = notification.object as? NSTextView else { return }
            let updated = tv.string
            if parent.text != updated {
                parent.text = updated
            }
            reportSelectionAndComposition(for: tv)
            if let container = tv.enclosingScrollView?.superview as? ComposerContainerNSView {
                recalculateHeightIfNeeded(for: container)
            }
        }

        func textViewDidChangeSelection(_ notification: Notification) {
            guard let tv = notification.object as? NSTextView else { return }
            reportSelectionAndComposition(for: tv)
        }

        func reportSelectionAndComposition(for textView: NSTextView) {
            let range = textView.selectedRange()
            let caret = NativeInlineCompletionCaret(
                selectionStart: range.location,
                selectionEnd: range.location + range.length
            )
            parent.onSelectionAndCompositionChanged(caret, textView.hasMarkedText())
        }

        func syncGhostMirror(
            for container: ComposerContainerNSView,
            text: String,
            completion: NativeInlineCompletion?
        ) {
            let mirror = container.ghostMirrorTextView
            let tv = container.textView
            let displayRemainder = (!tv.hasMarkedText() && !parent.isLocked && !parent.isDisabled)
                ? (completion?.displayRemainder ?? "")
                : ""

            let mirrorKey = "\(text)\u{0}\(displayRemainder)"
            if mirrorKey == lastMirrorKey {
                container.syncMirrorScrollOrigin()
                return
            }
            lastMirrorKey = mirrorKey

            if displayRemainder.isEmpty {
                mirror.textStorage?.setAttributedString(NSAttributedString(string: ""))
                container.mirrorScrollView.isHidden = true
                return
            }

            let font = tv.font ?? NSFont.preferredFont(forTextStyle: .body)
            let attributed = NSMutableAttributedString()
            if !text.isEmpty {
                attributed.append(NSAttributedString(
                    string: text,
                    attributes: [
                        .font: font,
                        .foregroundColor: NSColor.clear,
                    ]
                ))
            }
            attributed.append(NSAttributedString(
                string: displayRemainder,
                attributes: [
                    .font: font,
                    .foregroundColor: NSColor.placeholderTextColor,
                ]
            ))
            mirror.textStorage?.setAttributedString(attributed)
            container.mirrorScrollView.isHidden = false
            container.syncMirrorScrollOrigin()
        }

        func recalculateHeightIfNeeded(for container: ComposerContainerNSView) {
            let width = container.bounds.width
            guard width > 10 else { return }
            let tvHeight = usedTextHeight(for: container.textView)
            let mirrorHeight = container.mirrorScrollView.isHidden
                ? 0
                : usedTextHeight(for: container.ghostMirrorTextView)
            let maxFit = max(tvHeight, mirrorHeight)
            let clamped = max(parent.minHeight, min(parent.maxHeight, ceil(maxFit)))
            let needsScroll = maxFit > parent.maxHeight + 1
            if container.scrollView.hasVerticalScroller != needsScroll {
                container.scrollView.hasVerticalScroller = needsScroll
            }
            container.syncMirrorScrollOrigin()
            if abs(clamped - lastReportedHeight) > 0.5 {
                lastReportedHeight = clamped
                Task { @MainActor [weak self] in
                    self?.parent.measuredHeight = clamped
                }
            }
        }

        private func usedTextHeight(for textView: NSTextView) -> CGFloat {
            guard let tc = textView.textContainer, let lm = textView.layoutManager else {
                return parent.minHeight
            }
            lm.ensureLayout(for: tc)
            let rect = lm.usedRect(for: tc)
            return rect.height + textView.textContainerInset.height * 2
        }
    }
}

/// No-op on macOS because `ChatPlatformComposerTextInput` handles hardware keys directly
/// on its `ComposerNSTextView` with strict `hasMarkedText()` protection.
struct ChatPlatformComposerKeyMonitor: View {
    let isLocked: Bool
    let isComposerFocused: Bool
    let isSlashPickerOpen: Bool
    let isMentionPickerOpen: Bool
    let isHistoryPickerOpen: Bool
    let isInHistoryRecall: Bool
    let inlineCompletion: NativeInlineCompletion?
    let onSlashKey: @MainActor (ChatComposerKeyAction.Picker) -> Bool
    let onMentionKey: @MainActor (ChatComposerKeyAction.Picker) -> Bool
    let onHistoryKey: @MainActor (ChatComposerKeyAction.History) -> Bool
    let onCompletionKey: @MainActor (NativeInlineCompletionKeyAction) -> Bool

    var body: some View {
        Color.clear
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
    public var onReanchorBottom: (() -> Void)? = nil
    public let onScrollStateChanged: (MacTabScrollState) -> Void

    public init(
        tabID: String,
        initialScrollState: MacTabScrollState?,
        isContentReady: Bool,
        hasActiveJumpTarget: Bool,
        scrollToBottomTrigger: UInt64 = 0,
        reduceMotion: Bool = false,
        isTabBarVisible: Bool = false,
        onReanchorBottom: (() -> Void)? = nil,
        onScrollStateChanged: @escaping (MacTabScrollState) -> Void
    ) {
        self.tabID = tabID
        self.initialScrollState = initialScrollState
        self.isContentReady = isContentReady
        self.hasActiveJumpTarget = hasActiveJumpTarget
        self.scrollToBottomTrigger = scrollToBottomTrigger
        self.reduceMotion = reduceMotion
        self.isTabBarVisible = isTabBarVisible
        self.onReanchorBottom = onReanchorBottom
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
        private weak var observedDocumentView: NSView?
        private var lastTrackedTabID: String?
        private var lastScrollToBottomTrigger: UInt64
        private var hasRestoredCurrentTab = false
        private var isApplyingProgrammaticScroll = false
        private var settleState = NativeChatBottomSettleState()
        private var settleWorkItem: DispatchWorkItem?
        private var isUserLiveScrolling = false
        private var restoreAttempts = 0
        nonisolated(unsafe) private var boundsObserver: NSObjectProtocol?
        nonisolated(unsafe) private var documentFrameObserver: NSObjectProtocol?
        nonisolated(unsafe) private var willStartLiveScrollObserver: NSObjectProtocol?
        nonisolated(unsafe) private var didEndLiveScrollObserver: NSObjectProtocol?

        init(parent: MacScrollViewPositionTracker) {
            self.parent = parent
            self.lastTrackedTabID = parent.tabID
            self.lastScrollToBottomTrigger = parent.scrollToBottomTrigger
        }

        deinit {
            if let boundsObserver {
                NotificationCenter.default.removeObserver(boundsObserver)
            }
            if let documentFrameObserver {
                NotificationCenter.default.removeObserver(documentFrameObserver)
            }
            if let willStartLiveScrollObserver {
                NotificationCenter.default.removeObserver(willStartLiveScrollObserver)
            }
            if let didEndLiveScrollObserver {
                NotificationCenter.default.removeObserver(didEndLiveScrollObserver)
            }
        }

        func attachIfNeeded(to view: NSView) {
            if lastTrackedTabID != parent.tabID {
                lastTrackedTabID = parent.tabID
                cancelSettle(userInterrupted: false)
                hasRestoredCurrentTab = false
                restoreAttempts = 0
            }
            guard let found = view.enclosingScrollView else { return }
            if scrollView === found {
                attachDocumentViewObserverIfNeeded(on: found)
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
            willStartLiveScrollObserver = NotificationCenter.default.addObserver(
                forName: NSScrollView.willStartLiveScrollNotification,
                object: found,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    self.isUserLiveScrolling = true
                    self.cancelSettle(userInterrupted: true)
                }
            }
            didEndLiveScrollObserver = NotificationCenter.default.addObserver(
                forName: NSScrollView.didEndLiveScrollNotification,
                object: found,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.isUserLiveScrolling = false
                }
            }
            attachDocumentViewObserverIfNeeded(on: found)
            restoreIfReady()
        }

        private func attachDocumentViewObserverIfNeeded(on scrollView: NSScrollView) {
            let docView = scrollView.documentView
            guard observedDocumentView !== docView else { return }
            if let documentFrameObserver {
                NotificationCenter.default.removeObserver(documentFrameObserver)
                self.documentFrameObserver = nil
            }
            observedDocumentView = docView
            guard let docView else { return }
            docView.postsFrameChangedNotifications = true
            documentFrameObserver = NotificationCenter.default.addObserver(
                forName: NSView.frameDidChangeNotification,
                object: docView,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.handleDocumentFrameChanged()
                }
            }
        }

        func detach() {
            cancelSettle(userInterrupted: false)
            isUserLiveScrolling = false
            if let boundsObserver {
                NotificationCenter.default.removeObserver(boundsObserver)
                self.boundsObserver = nil
            }
            if let documentFrameObserver {
                NotificationCenter.default.removeObserver(documentFrameObserver)
                self.documentFrameObserver = nil
            }
            if let willStartLiveScrollObserver {
                NotificationCenter.default.removeObserver(willStartLiveScrollObserver)
                self.willStartLiveScrollObserver = nil
            }
            if let didEndLiveScrollObserver {
                NotificationCenter.default.removeObserver(didEndLiveScrollObserver)
                self.didEndLiveScrollObserver = nil
            }
            observedDocumentView = nil
            scrollView = nil
        }

        private func cancelSettle(userInterrupted: Bool) {
            settleWorkItem?.cancel()
            settleWorkItem = nil
            settleState.cancel(userInterrupted: userInterrupted)
        }

        private func scrollMetrics(for scrollView: NSScrollView, docView: NSView) -> (
            viewportHeight: Double,
            docHeight: Double,
            maxOffset: Double,
            distanceFromTop: Double,
            distanceFromBottom: Double,
            bottomOriginY: CGFloat
        ) {
            let viewportHeight = Double(scrollView.contentView.bounds.height)
            let docHeight = Double(docView.frame.height)
            let maxOffset = max(0, docHeight - viewportHeight)
            let originY = Double(scrollView.contentView.bounds.origin.y)
            let distanceFromTop: Double
            let distanceFromBottom: Double
            let bottomOriginY: CGFloat
            if docView.isFlipped {
                distanceFromTop = max(0, originY)
                distanceFromBottom = max(0, maxOffset - originY)
                bottomOriginY = CGFloat(maxOffset)
            } else {
                distanceFromTop = max(0, maxOffset - originY)
                distanceFromBottom = max(0, originY)
                bottomOriginY = 0
            }
            return (viewportHeight, docHeight, maxOffset, distanceFromTop, distanceFromBottom, bottomOriginY)
        }

        private func applyDirectScroll(
            to scrollView: NSScrollView,
            originY: CGFloat,
            animated: Bool
        ) {
            let clipView = scrollView.contentView
            let targetPoint = NSPoint(x: clipView.bounds.origin.x, y: originY)
            isApplyingProgrammaticScroll = true
            if animated {
                NSAnimationContext.runAnimationGroup { ctx in
                    ctx.duration = 0.2
                    ctx.allowsImplicitAnimation = true
                    clipView.animator().setBoundsOrigin(targetPoint)
                } completionHandler: { [weak self, weak scrollView] in
                    Task { @MainActor [weak self, weak scrollView] in
                        if let scrollView {
                            scrollView.reflectScrolledClipView(scrollView.contentView)
                        }
                        self?.isApplyingProgrammaticScroll = false
                    }
                }
            } else {
                clipView.scroll(to: targetPoint)
                scrollView.reflectScrolledClipView(clipView)
                DispatchQueue.main.async { [weak self] in
                    self?.isApplyingProgrammaticScroll = false
                }
            }
        }

        private func beginBottomSettle(
            on scrollView: NSScrollView,
            docView: NSView,
            reason: NativeChatBottomSettleReason,
            animateInitialJump: Bool
        ) {
            let metrics = scrollMetrics(for: scrollView, docView: docView)
            let now = ProcessInfo.processInfo.systemUptime
            settleState.begin(
                now: now,
                contentHeight: metrics.docHeight,
                reason: reason,
                animateInitialJump: animateInitialJump
            )
            applyDirectScroll(
                to: scrollView,
                originY: metrics.bottomOriginY,
                animated: animateInitialJump
            )
            parent.onScrollStateChanged(MacTabScrollState(
                scrollOffsetY: metrics.maxOffset,
                isPinnedToBottom: true
            ))
            let initialDelay = animateInitialJump
                ? min(NativeChatBottomSettleState.timerPollIntervalSeconds, settleState.windowSeconds)
                : 0.05
            scheduleSettleCheck(after: initialDelay)
        }

        private func scheduleSettleCheck(after delay: TimeInterval) {
            settleWorkItem?.cancel()
            let work = DispatchWorkItem { [weak self] in
                Task { @MainActor [weak self] in
                    self?.runSettleCheck()
                }
            }
            settleWorkItem = work
            DispatchQueue.main.asyncAfter(deadline: .now() + max(0.01, delay), execute: work)
        }

        private func runSettleCheck() {
            settleWorkItem = nil
            guard parent.isContentReady,
                  let scrollView,
                  let docView = scrollView.documentView else {
                cancelSettle(userInterrupted: false)
                return
            }
            let now = ProcessInfo.processInfo.systemUptime
            let metrics = scrollMetrics(for: scrollView, docView: docView)
            let decision = settleState.evaluateTimerCheck(
                now: now,
                contentHeight: metrics.docHeight,
                distanceFromBottom: metrics.distanceFromBottom,
                isUserInteracting: isUserLiveScrolling
            )
            switch decision {
            case .inactive:
                break
            case .wait(let delaySeconds):
                scheduleSettleCheck(after: delaySeconds)
            case .reapply(let delaySeconds):
                applyDirectScroll(to: scrollView, originY: metrics.bottomOriginY, animated: false)
                parent.onScrollStateChanged(MacTabScrollState(
                    scrollOffsetY: metrics.maxOffset,
                    isPinnedToBottom: true
                ))
                scheduleSettleCheck(after: delaySeconds)
            case .expired:
                handleBoundsChanged()
            }
        }

        func restoreIfReady() {
            guard !hasRestoredCurrentTab,
                  parent.isContentReady,
                  !parent.hasActiveJumpTarget,
                  let scrollView else {
                return
            }
            guard let docView = scrollView.documentView else { return }
            attachDocumentViewObserverIfNeeded(on: scrollView)
            let now = ProcessInfo.processInfo.systemUptime
            if settleState.isActive(at: now) {
                hasRestoredCurrentTab = true
                return
            }
            guard let saved = parent.initialScrollState,
                  !saved.isPinnedToBottom,
                  let savedTop = saved.scrollOffsetY else {
                hasRestoredCurrentTab = true
                if !isUserLiveScrolling {
                    beginBottomSettle(
                        on: scrollView,
                        docView: docView,
                        reason: .initialOpen,
                        animateInitialJump: false
                    )
                }
                return
            }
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
            applyDirectScroll(to: scrollView, originY: CGFloat(targetOriginY), animated: false)
        }

        func handleScrollToBottomTriggerIfNeeded() {
            guard parent.scrollToBottomTrigger != lastScrollToBottomTrigger else { return }
            lastScrollToBottomTrigger = parent.scrollToBottomTrigger
            guard let scrollView, let docView = scrollView.documentView else { return }
            attachDocumentViewObserverIfNeeded(on: scrollView)
            hasRestoredCurrentTab = true
            beginBottomSettle(
                on: scrollView,
                docView: docView,
                reason: .userJumpToBottom,
                animateInitialJump: !parent.reduceMotion
            )
        }

        private func handleDocumentFrameChanged() {
            guard parent.isContentReady,
                  let scrollView,
                  let docView = scrollView.documentView else {
                return
            }
            let now = ProcessInfo.processInfo.systemUptime
            let metrics = scrollMetrics(for: scrollView, docView: docView)
            guard settleState.shouldReapplyOnContentResize(
                now: now,
                newContentHeight: metrics.docHeight,
                distanceFromBottom: metrics.distanceFromBottom,
                isUserInteracting: isUserLiveScrolling
            ) else {
                return
            }
            applyDirectScroll(to: scrollView, originY: metrics.bottomOriginY, animated: false)
            parent.onScrollStateChanged(MacTabScrollState(
                scrollOffsetY: metrics.maxOffset,
                isPinnedToBottom: true
            ))
            let remaining = max(0.01, settleState.deadline - now)
            scheduleSettleCheck(after: min(NativeChatBottomSettleState.timerPollIntervalSeconds, remaining))
        }

        private func handleBoundsChanged() {
            guard parent.isContentReady,
                  let scrollView,
                  let docView = scrollView.documentView else {
                return
            }
            let now = ProcessInfo.processInfo.systemUptime
            if isUserLiveScrolling {
                cancelSettle(userInterrupted: true)
            }
            guard !isApplyingProgrammaticScroll else { return }
            let metrics = scrollMetrics(for: scrollView, docView: docView)
            let pinnedToBottom = NativeChatLatestScrollPolicy.isPinnedToBottom(
                documentHeight: metrics.docHeight,
                viewportHeight: metrics.viewportHeight,
                distanceFromBottom: metrics.distanceFromBottom
            )
            if !pinnedToBottom && settleState.shouldSuppressUnpin(at: now, isUserInteracting: isUserLiveScrolling) {
                return
            }
            parent.onScrollStateChanged(MacTabScrollState(
                scrollOffsetY: metrics.distanceFromTop,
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
