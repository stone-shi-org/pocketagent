#if os(iOS)
import Foundation
import PocketAgentCore
#if canImport(QuickLook)
import QuickLook
#endif
import SwiftUI
import UIKit
import UniformTypeIdentifiers
import WebKit

// MARK: - iOS/iPadOS Platform Image & Semantic Colors (PA-444)

public typealias ChatPlatformImage = UIImage

extension Image {
    init(chatPlatformImage: ChatPlatformImage) {
        self.init(uiImage: chatPlatformImage)
    }
}

enum ChatPlatformImageOps {
    static func makeImage(cgImage: CGImage, pixelSize: CGSize) -> ChatPlatformImage {
        UIImage(cgImage: cgImage, scale: 1.0, orientation: .up)
    }

    nonisolated static func fallbackDecodeCGImage(from rawData: Data) -> CGImage? {
        guard let uiImage = UIImage(data: rawData),
              let cgImage = uiImage.cgImage,
              cgImage.width > 0,
              cgImage.height > 0 else {
            return nil
        }
        return cgImage
    }

    static func cgImage(from image: ChatPlatformImage) -> CGImage? {
        image.cgImage
    }

    static func applyingLogicalSize(_ size: CGSize, to image: ChatPlatformImage) -> ChatPlatformImage {
        guard size.width > 0, let cg = image.cgImage else { return image }
        let scale = max(1.0, CGFloat(cg.width) / size.width)
        return UIImage(cgImage: cg, scale: scale, orientation: .up)
    }
}

enum ChatPlatformColors {
    static let textBackground = Color(uiColor: .systemBackground)
    static let windowBackground = Color(uiColor: .systemBackground)
    static let controlBackground = Color(uiColor: .secondarySystemBackground)
    static let separator = Color(uiColor: .separator)
    static let tertiaryLabel = Color(uiColor: .tertiaryLabel)
    static let systemRed = Color(uiColor: .systemRed)
    static let systemOrange = Color(uiColor: .systemOrange)
    static let systemGreen = Color(uiColor: .systemGreen)
}

enum ChatPlatformCapabilities {
    static let isTouchPlatform = true
    static let hoverHidesCopyButton = false
    static let minControlSize: CGFloat = 44

    @MainActor
    static var isPhone: Bool {
        UIDevice.current.userInterfaceIdiom == .phone
    }
}

private struct ChatIOSCompactWidthSyncModifier: ViewModifier {
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    func body(content: Content) -> some View {
        content.environment(\.chatIsCompactWidth, horizontalSizeClass == .compact)
    }
}

private struct ChatIOSAdaptivePopoverModifier<PopoverContent: View>: ViewModifier {
    @Binding var isPresented: Bool
    let isCompactWidth: Bool
    let arrowEdge: Edge
    @ViewBuilder let popoverContent: () -> PopoverContent

    func body(content: Content) -> some View {
        content
            .popover(
                isPresented: Binding(
                    get: { isPresented && !isCompactWidth },
                    set: { next in if !next { isPresented = false } }
                ),
                arrowEdge: arrowEdge
            ) {
                popoverContent()
            }
            .sheet(
                isPresented: Binding(
                    get: { isPresented && isCompactWidth },
                    set: { next in if !next { isPresented = false } }
                )
            ) {
                popoverContent()
                    .presentationDetents([.medium, .large])
                    .presentationDragIndicator(.visible)
            }
    }
}

extension View {
    func chatPlatformSyncCompactWidth() -> some View {
        modifier(ChatIOSCompactWidthSyncModifier())
    }

    func chatPlatformPopoverOrCompactSheet<Content: View>(
        isPresented: Binding<Bool>,
        isCompactWidth: Bool,
        arrowEdge: Edge = .top,
        @ViewBuilder content: @escaping () -> Content
    ) -> some View {
        modifier(ChatIOSAdaptivePopoverModifier(
            isPresented: isPresented,
            isCompactWidth: isCompactWidth,
            arrowEdge: arrowEdge,
            popoverContent: content
        ))
    }

    func chatPlatformAdaptiveSheetDetents() -> some View {
        self
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
    }

    func chatPlatformScrollDismissesKeyboardInteractively() -> some View {
        self.scrollDismissesKeyboard(.interactively)
    }

    func chatPlatformLinkButtonStyle() -> some View {
        buttonStyle(.borderless)
            .foregroundStyle(Color.accentColor)
    }

    func chatPlatformPointerEffect<S: Shape>(lift: Bool = false, in shape: S) -> some View {
        self
            .contentShape(.hoverEffect, shape)
            .hoverEffect(lift ? .lift : .highlight)
    }

    /// Adds extra bottom clearance strictly when an undocked (floating or split) iPad
    /// keyboard overlaps the bottom composer area. When a standard docked keyboard is
    /// shown, SwiftUI's `.safeAreaInset(edge: .bottom)` already lifts the composer so
    /// the measured overlap with the container's window frame is zero (no double lift).
    func chatPlatformFloatingKeyboardLift(composerMaxWidth: CGFloat) -> some View {
        modifier(ChatIOSFloatingKeyboardLiftModifier(composerMaxWidth: composerMaxWidth))
    }

    /// Enforces >= 44x44 pt touch targets on iOS/iPadOS without altering macOS layout.
    func chatPlatformTouchTarget(minWidth: CGFloat = 44, minHeight: CGFloat = 44) -> some View {
        frame(minWidth: minWidth, minHeight: minHeight)
            .contentShape(Rectangle())
    }

    /// Attaches a long-press `.contextMenu` on touch platforms (no-op on macOS so
    /// native desktop right-click text-selection menus are never displaced).
    func chatPlatformTouchContextMenu<MenuItems: View>(
        @ViewBuilder menuItems: () -> MenuItems
    ) -> some View {
        contextMenu {
            menuItems()
        }
    }
}

/// Single stable scroll container for touch-platform bottom trays (`pendingBrowserHelps`,
/// `pendingApprovals`, `queuedPrompts`). Never swaps view branches when keyboard height or
/// orientation changes, so `AskUserQuestion` `@State` answers and text-field focus survive
/// keyboard show/hide and rotation while staying capped cleanly above the keyboard.
struct ChatPlatformTouchTrayScrollContainer<Content: View>: View {
    let viewportHeight: CGFloat
    @ViewBuilder let content: () -> Content

    @State private var measuredContentHeight: CGFloat = 0

    var body: some View {
        let maxHeight = IPadComposerKeyboardPolicy.touchBottomTrayMaxHeight(viewportHeight: viewportHeight)
        let targetHeight = IPadComposerKeyboardPolicy.touchBottomTrayHeight(
            contentHeight: measuredContentHeight,
            viewportHeight: viewportHeight
        )
        ScrollView(.vertical, showsIndicators: true) {
            content()
                .onGeometryChange(for: CGFloat.self) { proxy in
                    proxy.size.height
                } action: { newHeight in
                    if newHeight.isFinite && newHeight > 1 && abs(newHeight - measuredContentHeight) > 0.5 {
                        measuredContentHeight = newHeight
                    }
                }
        }
        .scrollBounceBehavior(.basedOnSize)
        .frame(height: targetHeight)
        .frame(maxHeight: targetHeight ?? maxHeight)
    }
}

private struct ChatIOSFloatingKeyboardLiftModifier: ViewModifier {
    let composerMaxWidth: CGFloat

    @State private var containerWindowFrame: CGRect = .zero
    @State private var keyboardWindowFrame: CGRect = .zero
    @State private var isKeyboardVisible: Bool = false

    private var extraBottomLift: CGFloat {
        guard isKeyboardVisible else { return 0 }
        return IPadComposerKeyboardPolicy.floatingKeyboardExtraLift(
            containerFrameInWindow: containerWindowFrame,
            keyboardFrameInWindow: keyboardWindowFrame,
            composerMaxWidth: composerMaxWidth
        )
    }

    func body(content: Content) -> some View {
        content
            .padding(.bottom, extraBottomLift)
            .background(
                ChatIOSWindowFrameReader { frame in
                    if abs(frame.minY - containerWindowFrame.minY) > 1
                        || abs(frame.maxY - containerWindowFrame.maxY) > 1
                        || abs(frame.width - containerWindowFrame.width) > 1 {
                        containerWindowFrame = frame
                    }
                }
                .allowsHitTesting(false)
            )
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillChangeFrameNotification)) { note in
                updateKeyboardFrame(from: note, visible: true)
            }
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardDidChangeFrameNotification)) { note in
                updateKeyboardFrame(from: note, visible: true)
            }
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
                isKeyboardVisible = false
                keyboardWindowFrame = .zero
            }
    }

    private func updateKeyboardFrame(from notification: Notification, visible: Bool) {
        guard let screenFrame = notification.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect,
              let window = ChatActiveWindowFinder.keyWindow() else {
            isKeyboardVisible = false
            keyboardWindowFrame = .zero
            return
        }
        let converted = window.convert(screenFrame, from: nil)
        let overlapsWindow = converted.height > 1 && converted.minY < window.bounds.maxY - 1
        isKeyboardVisible = visible && overlapsWindow
        keyboardWindowFrame = overlapsWindow ? converted : .zero
    }
}

private struct ChatIOSWindowFrameReader: UIViewRepresentable {
    let onFrameChange: @MainActor (CGRect) -> Void

    func makeUIView(context: Context) -> FrameProbeView {
        let view = FrameProbeView()
        view.isUserInteractionEnabled = false
        view.backgroundColor = .clear
        view.onFrameChange = onFrameChange
        return view
    }

    func updateUIView(_ uiView: FrameProbeView, context: Context) {
        uiView.onFrameChange = onFrameChange
        uiView.reportFrameIfChanged()
    }

    @MainActor
    final class FrameProbeView: UIView {
        var onFrameChange: (@MainActor (CGRect) -> Void)?
        private var lastReported: CGRect = .zero
        private var isDispatchScheduled: Bool = false

        override func layoutSubviews() {
            super.layoutSubviews()
            reportFrameIfChanged()
        }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            reportFrameIfChanged()
        }

        func reportFrameIfChanged() {
            guard let window else { return }
            let rect = convert(bounds, to: window)
            guard rect.width > 0, rect.height > 0 else { return }
            // Normalize top edge to 0 so `padding(.bottom, extraBottomLift)` never alters
            // the measured frame (its minX, width, and bottom maxY stay invariant under lift),
            // preventing any layout feedback loop when floating/split keyboards appear.
            let stableRect = CGRect(x: rect.minX, y: 0, width: rect.width, height: rect.maxY)
            if abs(stableRect.minX - lastReported.minX) > 1
                || abs(stableRect.width - lastReported.width) > 1
                || abs(stableRect.maxY - lastReported.maxY) > 1 {
                lastReported = stableRect
                guard !isDispatchScheduled else { return }
                isDispatchScheduled = true
                DispatchQueue.main.async { [weak self] in
                    guard let self else { return }
                    self.isDispatchScheduled = false
                    self.onFrameChange?(self.lastReported)
                }
            }
        }
    }
}

// MARK: - iOS/iPadOS Pasteboard, Cursor, & Text Metrics

@MainActor
enum ChatPlatformClipboard {
    @discardableResult
    static func copy(_ value: String) -> Bool {
        UIPasteboard.general.string = value
        return true
    }
}

@MainActor
enum ChatPlatformCursor {
    static func pushPointingHand() {}
    static func pop() {}
}

enum ChatPlatformTextMetrics {
    static func headlineExceedsWidth(
        lead: String,
        change: String?,
        separator: String,
        availableWidth: CGFloat
    ) -> Bool {
        let bodyFont = UIFont.preferredFont(forTextStyle: .body)
        let regularAttrs: [NSAttributedString.Key: Any] = [.font: bodyFont]
        var totalWidth = (lead as NSString).size(withAttributes: regularAttrs).width
        if let change, !change.isEmpty {
            let semiboldFont = UIFont.systemFont(ofSize: bodyFont.pointSize, weight: .semibold)
            let semiboldAttrs: [NSAttributedString.Key: Any] = [.font: semiboldFont]
            totalWidth += ("\(separator)\(change)" as NSString)
                .size(withAttributes: semiboldAttrs).width
        }
        return totalWidth > availableWidth + 1
    }
}

// MARK: - Active Window Presenter Helper

@MainActor
private enum ChatActiveWindowFinder {
    static func keyWindow() -> UIWindow? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let activeScenes = scenes.filter { $0.activationState == .foregroundActive }
        for scene in activeScenes + scenes {
            if let key = scene.windows.first(where: { $0.isKeyWindow }) {
                return key
            }
            if let visible = scene.windows.first(where: { !$0.isHidden }) {
                return visible
            }
        }
        return nil
    }

    static func topViewController() -> UIViewController? {
        guard var current = keyWindow()?.rootViewController else { return nil }
        while let presented = current.presentedViewController, !presented.isBeingDismissed {
            current = presented
        }
        return current
    }
}

// MARK: - iOS/iPadOS Open & Save Panels (Files Picker & Share Sheet)

@MainActor
enum ChatPlatformFilePanels {
    private static var activeDocumentDelegate: DocumentPickerDelegate?
    private static var activeExportTempDirs: Set<URL> = []

    /// Immediately removes temporary files copied by `UIDocumentPickerViewController(..., asCopy: true)`
    /// once their bytes have been read into memory (or on failure / cancellation / App Lock).
    nonisolated static func cleanupTemporaryPickedFile(at url: URL) {
        guard IPadComposerKeyboardPolicy.isTemporaryPickedCopyURL(url) else { return }
        let fm = FileManager.default
        let standardized = url.standardizedFileURL
        try? fm.removeItem(at: standardized)
        // Remove empty per-pick parent folder inside `tmp` (never removing `tmp` itself).
        let parent = standardized.deletingLastPathComponent()
        if IPadComposerKeyboardPolicy.isTemporaryPickedCopyURL(parent),
           let contents = try? fm.contentsOfDirectory(atPath: parent.path),
           contents.isEmpty {
            try? fm.removeItem(at: parent)
        }
    }

    nonisolated static func deleteTemporaryPickedCopies(_ urls: [URL]) {
        for url in urls {
            cleanupTemporaryPickedFile(at: url)
        }
    }

    /// Immediately purges any temporary share-sheet export directories on App Lock,
    /// logout, or server switch so zero exported markdown lingers on disk.
    static func wipeAllTemporaryFiles() {
        let dirs = activeExportTempDirs
        activeExportTempDirs.removeAll()
        for dir in dirs {
            try? FileManager.default.removeItem(at: dir)
        }
    }

    static func presentOpenFiles(
        remaining: Int,
        isLockedProvider: @escaping @MainActor () -> Bool,
        onPicked: @escaping @MainActor ([URL]) -> Void
    ) {
        guard remaining > 0,
              !isLockedProvider(),
              let presenter = ChatActiveWindowFinder.topViewController() else {
            return
        }
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.item], asCopy: true)
        picker.allowsMultipleSelection = remaining > 1
        let delegate = DocumentPickerDelegate(
            isLockedProvider: isLockedProvider,
            onFinish: { urls in
                activeDocumentDelegate = nil
                if !urls.isEmpty {
                    onPicked(urls)
                }
            }
        )
        activeDocumentDelegate = delegate
        picker.delegate = delegate
        presenter.present(picker, animated: true)
    }

    static func presentSaveMarkdown(
        suggestedFilename: String,
        markdown: String,
        isLockedProvider: @escaping @MainActor () -> Bool,
        onResult: @escaping @MainActor (Result<String, Error>) -> Void
    ) {
        guard !isLockedProvider(),
              let presenter = ChatActiveWindowFinder.topViewController() else {
            return
        }
        let safeName = FilenameSanitizer.sanitize(suggestedFilename)
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("PocketAgentChatExport-\(UUID().uuidString)", isDirectory: true)
        let fileURL = tempDir.appendingPathComponent(safeName)
        do {
            try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
            try Data(markdown.utf8).write(to: fileURL, options: [.atomic, .completeFileProtection])
        } catch {
            try? FileManager.default.removeItem(at: tempDir)
            onResult(.failure(error))
            return
        }
        activeExportTempDirs.insert(tempDir)

        let activity = UIActivityViewController(activityItems: [fileURL], applicationActivities: nil)
        if let popover = activity.popoverPresentationController {
            let safeInsets = presenter.view.safeAreaInsets
            let anchor = ExternalDisplayLayout.centeredPopoverAnchor(
                boundsWidth: Double(presenter.view.bounds.width),
                boundsHeight: Double(presenter.view.bounds.height),
                safeTop: Double(safeInsets.top),
                safeBottom: Double(safeInsets.bottom),
                safeLeading: Double(safeInsets.left),
                safeTrailing: Double(safeInsets.right)
            )
            popover.sourceView = presenter.view
            popover.sourceRect = CGRect(
                x: anchor.x,
                y: anchor.y,
                width: anchor.width,
                height: anchor.height
            )
            popover.permittedArrowDirections = []
        }
        activity.completionWithItemsHandler = { _, completed, _, error in
            try? FileManager.default.removeItem(at: tempDir)
            Task { @MainActor in
                activeExportTempDirs.remove(tempDir)
                if let error {
                    onResult(.failure(error))
                } else if completed {
                    onResult(.success(safeName))
                }
            }
        }
        presenter.present(activity, animated: true)
    }

    @MainActor
    private final class DocumentPickerDelegate: NSObject, UIDocumentPickerDelegate {
        let isLockedProvider: @MainActor () -> Bool
        let onFinish: @MainActor ([URL]) -> Void

        init(
            isLockedProvider: @escaping @MainActor () -> Bool,
            onFinish: @escaping @MainActor ([URL]) -> Void
        ) {
            self.isLockedProvider = isLockedProvider
            self.onFinish = onFinish
        }

        func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
            guard !isLockedProvider() else {
                ChatPlatformFilePanels.deleteTemporaryPickedCopies(urls)
                onFinish([])
                return
            }
            onFinish(urls)
        }

        func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
            onFinish([])
        }
    }
}

// MARK: - iOS/iPadOS Glass Surfaces (PA-438 / PA-444)

/// Single-layer back panel behind docked pinned prompts, matching macOS's PA-438 Liquid
/// Glass exception on iOS 26+, `.regularMaterial` on iOS 17/18, and opaque background
/// under Reduce Transparency.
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
            if #available(iOS 26, *) {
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
            if #available(iOS 26, *) {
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
            if #available(iOS 26, *) {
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

// MARK: - iPadOS Drag-and-Drop Container (SwiftUI `.onDrop` on Chat Container)

private enum ChatIOSDropTypes {
    static let acceptedUTTypes: [UTType] =
        DropPayloadValidator.acceptedUTTypeIdentifiers.compactMap(UTType.init)
}

struct ChatPlatformDropContainer<Content: View>: View {
    let isDropEnabled: Bool
    let onDropValidated: @MainActor (ValidatedDropBatch) -> Void
    @ViewBuilder let content: () -> Content

    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @State private var isDropTargeted = false

    var body: some View {
        content()
            .onDrop(
                of: ChatIOSDropTypes.acceptedUTTypes,
                delegate: ChatIOSDropDelegate(
                    acceptedUTTypes: ChatIOSDropTypes.acceptedUTTypes,
                    isDropEnabled: isDropEnabled,
                    isTargeted: $isDropTargeted,
                    onDropValidated: onDropValidated
                )
            )
            .overlay {
                if isDropTargeted && isDropEnabled {
                    dropHighlightOverlay
                        .allowsHitTesting(false)
                        .transition(reduceMotion ? .identity : .opacity)
                }
            }
            .onChange(of: isDropEnabled) { _, enabled in
                if !enabled {
                    isDropTargeted = false
                }
            }
    }

    private var dropHighlightOverlay: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        let isIncreaseContrast = colorSchemeContrast == .increased
        return ZStack {
            if reduceTransparency {
                ChatPlatformColors.windowBackground.opacity(0.86)
            } else {
                Rectangle().fill(.ultraThinMaterial)
            }
            VStack(spacing: 8) {
                Image(systemName: "arrow.down.doc")
                    .font(.largeTitle.weight(.medium))
                    .foregroundStyle(Color.accentColor)
                Text("Drop images, PDFs, text, or links to attach")
                    .font(.headline)
                    .foregroundStyle(.primary)
            }
            .padding(.horizontal, 24)
            .padding(.vertical, 18)
            .background(
                ChatPlatformColors.controlBackground.opacity(reduceTransparency ? 0.98 : 0.90),
                in: shape
            )
            .overlay(
                shape.stroke(
                    Color.accentColor.opacity(isIncreaseContrast ? 0.95 : 0.65),
                    style: StrokeStyle(lineWidth: isIncreaseContrast ? 2.5 : 2, dash: [8, 5])
                )
            )
        }
        .accessibilityHidden(true)
    }
}

private struct ChatIOSDropDelegate: DropDelegate {
    let acceptedUTTypes: [UTType]
    let isDropEnabled: Bool
    @Binding var isTargeted: Bool
    let onDropValidated: @MainActor (ValidatedDropBatch) -> Void

    func validateDrop(info: DropInfo) -> Bool {
        guard isDropEnabled else { return false }
        if info.hasItemsConforming(to: [IPadSessionTabDragPayload.utType]) {
            return false
        }
        return info.hasItemsConforming(to: acceptedUTTypes)
    }

    func dropEntered(info: DropInfo) {
        if validateDrop(info: info) {
            isTargeted = true
        }
    }

    func dropUpdated(info: DropInfo) -> DropProposal? {
        guard validateDrop(info: info) else {
            isTargeted = false
            return DropProposal(operation: .cancel)
        }
        return DropProposal(operation: .copy)
    }

    func dropExited(info: DropInfo) {
        isTargeted = false
    }

    func performDrop(info: DropInfo) -> Bool {
        isTargeted = false
        guard validateDrop(info: info) else { return false }
        let providers = info.itemProviders(for: acceptedUTTypes).filter {
            !$0.hasItemConformingToTypeIdentifier(IPadSessionTabDragPayload.typeIdentifier)
        }
        guard !providers.isEmpty else { return false }
        let deliver = onDropValidated
        let allowed = isDropEnabled
        Task { @MainActor in
            guard let batch = await DropTargetController.extractValidatedBatch(
                from: providers,
                isAllowed: { allowed }
            ) else {
                return
            }
            deliver(batch)
        }
        return true
    }
}

// MARK: - iOS/iPadOS In-Memory Quick Look Presenter (`QLPreviewController`)

@MainActor
enum ChatPlatformQuickLookImpl {
    private static let staging = QuickLookTempStaging()
    private static var activeSession: InlineQuickLookSession?

    @discardableResult
    static func presentInlineData(
        data: Data,
        filename: String,
        mimeType: String,
        isLockedProvider: @escaping @MainActor () -> Bool
    ) -> Bool {
        #if canImport(QuickLook)
        guard !isLockedProvider(),
              !data.isEmpty,
              let normalizedMime = QuickLookMimeAllowlist.normalize(mimeType),
              QuickLookRequestValidator.isWithinDownloadCap(data.count),
              let presenter = ChatActiveWindowFinder.topViewController() else {
            return false
        }

        _ = staging.pruneStaleDirectories()
        cancelAndDismissAll(reason: .dismissed)

        let safeFilename = (try? QuickLookRequestValidator.sanitizeFilename(filename, mimeType: normalizedMime))
            ?? "image.\(QuickLookMimeAllowlist.preferredExtension(for: normalizedMime))"
        let staged: (directoryURL: URL, fileURL: URL)
        do {
            staged = try staging.stage(data: data, filename: safeFilename, mimeType: normalizedMime)
        } catch {
            return false
        }

        guard !isLockedProvider() else {
            staging.cleanup(directoryURL: staged.directoryURL)
            return false
        }

        let session = InlineQuickLookSession(
            fileURL: staged.fileURL,
            title: safeFilename,
            stagedDirectoryURL: staged.directoryURL,
            onDismiss: {
                if activeSession?.stagedDirectoryURL == staged.directoryURL {
                    activeSession = nil
                }
                staging.cleanup(directoryURL: staged.directoryURL)
            }
        )
        activeSession = session

        let ql = QLPreviewController()
        ql.dataSource = session
        ql.delegate = session
        session.controller = ql
        presenter.present(ql, animated: true)
        return true
        #else
        return false
        #endif
    }

    static func cancelAndDismissAll(reason: QuickLookCancelReason?) {
        if let session = activeSession {
            activeSession = nil
            session.controller?.dismiss(animated: false)
            staging.cleanup(directoryURL: session.stagedDirectoryURL)
        }
        _ = staging.removeAll()
    }

    #if canImport(QuickLook)
    @MainActor
    private final class InlineQuickLookSession: NSObject, QLPreviewControllerDataSource, QLPreviewControllerDelegate {
        let previewItem: InlinePreviewItem
        let stagedDirectoryURL: URL
        let onDismiss: @MainActor () -> Void
        weak var controller: QLPreviewController?

        init(
            fileURL: URL,
            title: String,
            stagedDirectoryURL: URL,
            onDismiss: @escaping @MainActor () -> Void
        ) {
            self.previewItem = InlinePreviewItem(url: fileURL, title: title)
            self.stagedDirectoryURL = stagedDirectoryURL
            self.onDismiss = onDismiss
            super.init()
        }

        nonisolated func numberOfPreviewItems(in controller: QLPreviewController) -> Int {
            1
        }

        nonisolated func previewController(
            _ controller: QLPreviewController,
            previewItemAt index: Int
        ) -> QLPreviewItem {
            previewItem
        }

        nonisolated func previewControllerDidDismiss(_ controller: QLPreviewController) {
            let dismissHandler = onDismiss
            Task { @MainActor in
                dismissHandler()
            }
        }
    }

    private final class InlinePreviewItem: NSObject, QLPreviewItem, @unchecked Sendable {
        let previewItemURL: URL?
        let previewItemTitle: String?

        init(url: URL, title: String) {
            self.previewItemURL = url
            self.previewItemTitle = title
        }
    }
    #endif
}

// MARK: - iOS/iPadOS Composer Text Input (Hardware vs On-Screen Keyboard + CJK IME Safe)

/// Multi-line composer text input for iPadOS/iOS:
/// - Renders pixel-aligned inline ghost-text autocomplete (`PA-460`) via a synchronized
///   non-interactive mirror `UITextView` so IME composition, undo, selection, and auto-grow
///   stay completely untouched.
/// - Hardware keyboard: `Return` sends (or confirms slash/mention picker), `Shift-Return`
///   inserts a newline, `Tab` / `Ctrl+→` / `Option+→` / empty-box `→` / `Escape` drive
///   inline completions, and `Up`/`Down` navigate pickers and synced prompt history.
/// - On-screen software keyboard: `Return` always inserts a newline (user taps Send).
/// - CJK / dead-key IME: whenever `markedTextRange != nil`, `Return`, `Tab`, and arrow keys
///   pass untouched to the input method and NEVER send or hijack composition.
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

    static let minInputHeight: CGFloat = 34
    static let maxInputHeight: CGFloat = 148

    var body: some View {
        ZStack(alignment: .topLeading) {
            if text.isEmpty && inlineCompletion == nil {
                Text(placeholder)
                    .font(.body)
                    .foregroundStyle(Color(uiColor: .placeholderText))
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .padding(.vertical, 6)
                    .padding(.horizontal, 2)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }

            ChatHardwareKeyboardTextView(
                placeholder: placeholder,
                text: $text,
                inlineCompletion: inlineCompletion,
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
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("macNativeChat.composerInput")
    }
}

struct ChatHardwareKeyboardTextView: UIViewRepresentable {
    let placeholder: String
    @Binding var text: String
    let inlineCompletion: NativeInlineCompletion?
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

    static func configureContainer(
        _ container: ComposerContainerUIView,
        placeholder: String,
        text: String,
        isEditable: Bool
    ) {
        container.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        container.setContentHuggingPriority(.defaultLow, for: .horizontal)
        container.clipsToBounds = true

        let tv = container.textView
        let mirror = container.ghostMirrorTextView

        let bodyFont = UIFont.preferredFont(forTextStyle: .body)
        for view in [mirror, tv] {
            view.backgroundColor = .clear
            view.font = bodyFont
            view.adjustsFontForContentSizeCategory = true
            view.textContainerInset = UIEdgeInsets(top: 6, left: 0, bottom: 6, right: 0)
            view.textContainer.lineFragmentPadding = 2
            view.textContainer.widthTracksTextView = true
            view.textContainer.lineBreakMode = .byWordWrapping
            view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            view.setContentHuggingPriority(.defaultLow, for: .horizontal)
            view.showsHorizontalScrollIndicator = false
            view.alwaysBounceHorizontal = false
            view.isScrollEnabled = false
        }

        mirror.isEditable = false
        mirror.isSelectable = false
        mirror.isUserInteractionEnabled = false
        mirror.isAccessibilityElement = false
        mirror.accessibilityElementsHidden = true
        mirror.showsVerticalScrollIndicator = false

        tv.textColor = .label
        tv.returnKeyType = .default
        tv.keyboardDismissMode = .interactive
        tv.autocapitalizationType = .sentences
        tv.autocorrectionType = .default
        tv.accessibilityLabel = placeholder.isEmpty ? "Message" : placeholder
        tv.accessibilityHint = "Type a message to send"
        tv.accessibilityIdentifier = "macNativeChat.composerTextView"
        tv.text = text
        tv.isEditable = isEditable
        tv.isSelectable = isEditable
    }

    func makeUIView(context: Context) -> ComposerContainerUIView {
        let container = ComposerContainerUIView()
        Self.configureContainer(
            container,
            placeholder: placeholder,
            text: text,
            isEditable: !isDisabled && !isLocked
        )
        let tv = container.textView
        tv.delegate = context.coordinator
        tv.coordinator = context.coordinator
        container.coordinator = context.coordinator
        context.coordinator.syncGhostMirror(for: container, text: text, completion: inlineCompletion)
        return container
    }

    func sizeThatFits(
        _ proposal: ProposedViewSize,
        uiView: ComposerContainerUIView,
        context: Context
    ) -> CGSize? {
        Self.resolveFittingSize(
            proposal: proposal,
            uiView: uiView,
            minHeight: minHeight,
            maxHeight: maxHeight
        )
    }

    static func resolveFittingSize(
        proposal: ProposedViewSize,
        uiView: ComposerContainerUIView,
        minHeight: CGFloat,
        maxHeight: CGFloat
    ) -> CGSize {
        let targetWidth: CGFloat
        if let proposedWidth = proposal.width, proposedWidth.isFinite {
            guard proposedWidth > 10 else {
                return CGSize(width: max(0, proposedWidth), height: minHeight)
            }
            targetWidth = proposedWidth
        } else {
            targetWidth = uiView.bounds.width > 10 ? uiView.bounds.width : 240
        }

        let metrics = uiView.measureWrappedLayout(
            forWidth: targetWidth,
            minHeight: minHeight,
            maxHeight: maxHeight
        )
        return CGSize(width: targetWidth, height: metrics.clampedHeight)
    }

    func updateUIView(_ uiView: ComposerContainerUIView, context: Context) {
        context.coordinator.parent = self
        uiView.coordinator = context.coordinator
        let tv = uiView.textView
        tv.coordinator = context.coordinator
        let desiredLabel = placeholder.isEmpty ? "Message" : placeholder
        if tv.accessibilityLabel != desiredLabel {
            tv.accessibilityLabel = desiredLabel
        }
        let canEdit = !isDisabled && !isLocked
        if tv.isEditable != canEdit {
            tv.isEditable = canEdit
            tv.isSelectable = canEdit
        }
        if !canEdit && tv.isFirstResponder {
            tv.resignFirstResponder()
        }
        var didReplaceText = false
        // Never overwrite text while CJK / dead-key IME has active marked text.
        if tv.markedTextRange == nil && tv.text != text {
            tv.text = text
            let endPos = (text as NSString).length
            tv.selectedRange = NSRange(location: endPos, length: 0)
            didReplaceText = true
            let coordinator = context.coordinator
            Task { @MainActor [weak tv, weak coordinator] in
                guard let tv else { return }
                coordinator?.reportSelectionAndComposition(for: tv)
            }
        }
        context.coordinator.syncGhostMirror(for: uiView, text: text, completion: inlineCompletion)
        context.coordinator.updateScrollState(
            for: uiView,
            ensureCaretVisibleIfScrolling: didReplaceText
        )
    }

    @MainActor
    final class ComposerContainerUIView: UIView {
        struct WrappedLayoutMetrics: Equatable {
            let clampedHeight: CGFloat
            let needsScroll: Bool
        }

        let ghostMirrorTextView = UITextView()
        let textView = ComposerUITextView()
        weak var coordinator: Coordinator?

        override init(frame: CGRect) {
            super.init(frame: frame)
            backgroundColor = .clear
            clipsToBounds = true
            addSubview(ghostMirrorTextView)
            addSubview(textView)
            registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (view: ComposerContainerUIView, _) in
                view.invalidateIntrinsicContentSize()
                view.setNeedsLayout()
            }
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) {
            fatalError("init(coder:) has not been implemented")
        }

        override var intrinsicContentSize: CGSize {
            CGSize(width: UIView.noIntrinsicMetric, height: UIView.noIntrinsicMetric)
        }

        override func sizeThatFits(_ size: CGSize) -> CGSize {
            let width = (size.width.isFinite && size.width > 10)
                ? size.width
                : (bounds.width > 10 ? bounds.width : 240)
            let minH = coordinator?.parent.minHeight ?? ChatPlatformComposerTextInput.minInputHeight
            let maxH = coordinator?.parent.maxHeight ?? ChatPlatformComposerTextInput.maxInputHeight
            let metrics = measureWrappedLayout(forWidth: width, minHeight: minH, maxHeight: maxH)
            return CGSize(width: width, height: metrics.clampedHeight)
        }

        func measureWrappedLayout(
            forWidth width: CGFloat,
            minHeight: CGFloat,
            maxHeight: CGFloat
        ) -> WrappedLayoutMetrics {
            guard width.isFinite, width > 10 else {
                return WrappedLayoutMetrics(clampedHeight: minHeight, needsScroll: false)
            }
            let constraint = CGSize(width: width, height: .greatestFiniteMagnitude)
            let tvFit = textView.sizeThatFits(constraint)
            let ghostFit = ghostMirrorTextView.isHidden
                ? CGSize.zero
                : ghostMirrorTextView.sizeThatFits(constraint)
            let maxFitHeight = max(tvFit.height, ghostFit.height)
            let clamped = max(minHeight, min(maxHeight, ceil(maxFitHeight)))
            let needsScroll = maxFitHeight > maxHeight + 1
            return WrappedLayoutMetrics(clampedHeight: clamped, needsScroll: needsScroll)
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            if ghostMirrorTextView.frame != bounds {
                ghostMirrorTextView.frame = bounds
            }
            if textView.frame != bounds {
                textView.frame = bounds
            }
            coordinator?.updateScrollState(for: self)
            ghostMirrorTextView.contentOffset = textView.contentOffset
        }
    }

    @MainActor
    final class ComposerUITextView: UITextView {
        weak var coordinator: Coordinator?

        override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
            guard let coordinator,
                  isFirstResponder,
                  markedTextRange == nil,
                  !coordinator.parent.isLocked,
                  !coordinator.parent.isDisabled else {
                super.pressesBegan(presses, with: event)
                return
            }

            var handled = false
            for press in presses {
                guard let key = press.key else { continue }
                let mods = key.modifierFlags.intersection([.command, .control, .alternate, .shift])

                let hasShift = mods.contains(.shift)
                let hasOtherModifiers = !mods.subtracting([.shift]).isEmpty
                let isReturnKey = key.keyCode == .keyboardReturnOrEnter || key.keyCode == .keypadEnter
                if isReturnKey {
                    let decision = IPadComposerKeyboardPolicy.resolveHardwareReturn(
                        hasMarkedText: markedTextRange != nil,
                        hasShiftModifier: hasShift,
                        hasOtherModifiers: hasOtherModifiers,
                        isSlashPickerOpen: coordinator.parent.isSlashPickerOpen,
                        isMentionPickerOpen: coordinator.parent.isMentionPickerOpen
                    )
                    switch decision {
                    case .passToSystem:
                        continue
                    case .confirmSlashPicker:
                        if coordinator.parent.onSlashKey(.confirm) {
                            handled = true
                            continue
                        }
                    case .confirmMentionPicker:
                        if coordinator.parent.onMentionKey(.confirm) {
                            handled = true
                            continue
                        }
                    case .submitDraft:
                        coordinator.parent.onSubmit()
                        handled = true
                        continue
                    }
                }

                // Inline ghost-text completion bindings (`Tab`, `Ctrl/Option+→`, empty-box `→`, `Esc`).
                if let completion = coordinator.parent.inlineCompletion,
                   !coordinator.parent.isSlashPickerOpen,
                   !coordinator.parent.isMentionPickerOpen,
                   !coordinator.parent.isHistoryPickerOpen {
                    let mappedKey: NativeInlineCompletionKey
                    switch key.keyCode {
                    case .keyboardTab: mappedKey = .tab
                    case .keyboardRightArrow: mappedKey = .arrowRight
                    case .keyboardEscape: mappedKey = .escape
                    default: mappedKey = .other
                    }
                    if mappedKey != .other {
                        let keyEvent = NativeInlineCompletionKeyEvent(
                            key: mappedKey,
                            shift: mods.contains(.shift),
                            control: mods.contains(.control),
                            option: mods.contains(.alternate),
                            command: mods.contains(.command)
                        )
                        if let action = NativeInlineCompletionResolver.resolveKeyAction(
                            event: keyEvent,
                            text: self.text ?? "",
                            completion: completion,
                            pickerOpen: coordinator.parent.isSlashPickerOpen,
                            mentionOpen: coordinator.parent.isMentionPickerOpen,
                            historyPickerOpen: coordinator.parent.isHistoryPickerOpen,
                            inHistoryRecall: coordinator.parent.isInHistoryRecall
                        ), coordinator.parent.onCompletionKey(action) {
                            handled = true
                            continue
                        }
                    }
                }

                guard mods.isEmpty else { continue }

                if coordinator.parent.isSlashPickerOpen {
                    switch key.keyCode {
                    case .keyboardUpArrow:
                        handled = coordinator.parent.onSlashKey(.moveUp) || handled
                    case .keyboardDownArrow:
                        handled = coordinator.parent.onSlashKey(.moveDown) || handled
                    case .keyboardTab:
                        handled = coordinator.parent.onSlashKey(.confirm) || handled
                    case .keyboardEscape:
                        handled = coordinator.parent.onSlashKey(.dismiss) || handled
                    default:
                        break
                    }
                    if handled { continue }
                }

                if coordinator.parent.isMentionPickerOpen {
                    switch key.keyCode {
                    case .keyboardUpArrow:
                        handled = coordinator.parent.onMentionKey(.moveUp) || handled
                    case .keyboardDownArrow:
                        handled = coordinator.parent.onMentionKey(.moveDown) || handled
                    case .keyboardTab:
                        handled = coordinator.parent.onMentionKey(.confirm) || handled
                    case .keyboardEscape:
                        handled = coordinator.parent.onMentionKey(.dismiss) || handled
                    default:
                        break
                    }
                    if handled { continue }
                }

                if key.keyCode == .keyboardUpArrow || key.keyCode == .keyboardDownArrow {
                    let current = self.text ?? ""
                    if !current.contains("\n") {
                        let action: ChatComposerKeyAction.History =
                            (key.keyCode == .keyboardUpArrow) ? .previous : .next
                        if coordinator.parent.onHistoryKey(action) {
                            handled = true
                            continue
                        }
                    }
                }
            }

            if !handled {
                super.pressesBegan(presses, with: event)
            }
        }
    }

    @MainActor
    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: ChatHardwareKeyboardTextView
        private var lastMeasuredHeight: CGFloat = 0
        private var lastMirrorKey: String = ""
        private var pendingScrollCaretIntoView: Bool = false

        init(parent: ChatHardwareKeyboardTextView) {
            self.parent = parent
        }

        func textViewDidBeginEditing(_ textView: UITextView) {
            parent.onFocusChanged(true)
            reportSelectionAndComposition(for: textView)
        }

        func textViewDidEndEditing(_ textView: UITextView) {
            parent.onFocusChanged(false)
        }

        func textViewDidChange(_ textView: UITextView) {
            let updated = textView.text ?? ""
            if parent.text != updated {
                parent.text = updated
            }
            reportSelectionAndComposition(for: textView)
            if let container = textView.superview as? ComposerContainerUIView {
                updateScrollState(for: container, ensureCaretVisibleIfScrolling: true)
            }
        }

        func textViewDidChangeSelection(_ textView: UITextView) {
            reportSelectionAndComposition(for: textView)
        }

        func scrollViewDidScroll(_ scrollView: UIScrollView) {
            if let container = scrollView.superview as? ComposerContainerUIView {
                container.ghostMirrorTextView.contentOffset = scrollView.contentOffset
            }
        }

        func reportSelectionAndComposition(for textView: UITextView) {
            let range = textView.selectedRange
            let caret = NativeInlineCompletionCaret(
                selectionStart: range.location,
                selectionEnd: range.location + range.length
            )
            let composing = textView.markedTextRange != nil
            parent.onSelectionAndCompositionChanged(caret, composing)
        }

        func syncGhostMirror(
            for container: ComposerContainerUIView,
            text: String,
            completion: NativeInlineCompletion?
        ) {
            let mirror = container.ghostMirrorTextView
            let tv = container.textView
            let displayRemainder = (tv.markedTextRange == nil && !parent.isLocked && !parent.isDisabled)
                ? (completion?.displayRemainder ?? "")
                : ""

            let mirrorKey = "\(text)\u{0}\(displayRemainder)"
            if mirrorKey == lastMirrorKey {
                mirror.contentOffset = tv.contentOffset
                return
            }
            lastMirrorKey = mirrorKey

            if displayRemainder.isEmpty {
                mirror.attributedText = NSAttributedString(string: "")
                mirror.isHidden = true
                return
            }

            let font = tv.font ?? UIFont.preferredFont(forTextStyle: .body)
            let attributed = NSMutableAttributedString()
            if !text.isEmpty {
                attributed.append(NSAttributedString(
                    string: text,
                    attributes: [
                        .font: font,
                        .foregroundColor: UIColor.clear,
                    ]
                ))
            }
            attributed.append(NSAttributedString(
                string: displayRemainder,
                attributes: [
                    .font: font,
                    .foregroundColor: UIColor.placeholderText,
                ]
            ))
            mirror.attributedText = attributed
            mirror.isHidden = false
            mirror.contentOffset = tv.contentOffset
        }

        func updateScrollState(
            for container: ComposerContainerUIView,
            ensureCaretVisibleIfScrolling: Bool = false
        ) {
            let textView = container.textView
            let mirror = container.ghostMirrorTextView
            let width = container.bounds.width
            guard width > 10 else { return }
            let metrics = container.measureWrappedLayout(
                forWidth: width,
                minHeight: parent.minHeight,
                maxHeight: parent.maxHeight
            )
            if textView.isScrollEnabled != metrics.needsScroll {
                if !metrics.needsScroll {
                    textView.setContentOffset(.zero, animated: false)
                    mirror.setContentOffset(.zero, animated: false)
                }
                textView.isScrollEnabled = metrics.needsScroll
                mirror.isScrollEnabled = metrics.needsScroll
                if metrics.needsScroll {
                    pendingScrollCaretIntoView = true
                }
            }
            if metrics.needsScroll && (ensureCaretVisibleIfScrolling || pendingScrollCaretIntoView) {
                if textView.isFirstResponder {
                    textView.scrollRangeToVisible(textView.selectedRange)
                }
                pendingScrollCaretIntoView = abs(container.bounds.height - metrics.clampedHeight) > 1
            } else if !metrics.needsScroll {
                pendingScrollCaretIntoView = false
            }
            mirror.contentOffset = textView.contentOffset
            if abs(metrics.clampedHeight - lastMeasuredHeight) > 0.5 {
                lastMeasuredHeight = metrics.clampedHeight
                container.invalidateIntrinsicContentSize()
            }
        }
    }
}

/// No-op on iOS because `ChatPlatformComposerTextInput` intercepts hardware keyboard
/// presses directly on its `UITextView`.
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

// MARK: - iOS/iPadOS UIScrollView Position Tracker (Pin-to-Bottom & Restore)

/// Pure decision policy scoping `UIScrollView.bounds` scroll compensation strictly to
/// session tab-bar appearance/disappearance so composer line growth, keyboard resizing,
/// and unrelated layout changes never shift the transcript offset (PA-445).
public struct ChatTabBarScrollCompensationState: Equatable, Sendable {
    public private(set) var lastTabBarVisible: Bool
    private var pendingTabBarAppeared: Bool?
    private var pendingDeadline: Date?

    public init(initialTabBarVisible: Bool = false) {
        self.lastTabBarVisible = initialTabBarVisible
    }

    public mutating func recordTabBarVisibility(_ isVisible: Bool, now: Date = Date()) {
        guard isVisible != lastTabBarVisible else { return }
        lastTabBarVisible = isVisible
        pendingTabBarAppeared = isVisible
        pendingDeadline = now.addingTimeInterval(0.35)
    }

    public mutating func reset(tabBarVisible: Bool) {
        lastTabBarVisible = tabBarVisible
        pendingTabBarAppeared = nil
        pendingDeadline = nil
    }

    /// Returns `true` ONLY when a `bounds.height` change occurs within the active
    /// tab-bar toggle window, matches the expected sign (`appeared => deltaH < 0`,
    /// `disappeared => deltaH > 0`), and falls within the tab-bar height range (`32...76 pt`).
    public mutating func shouldCompensate(deltaHeight: Double, now: Date = Date()) -> Bool {
        guard let appeared = pendingTabBarAppeared,
              let deadline = pendingDeadline else {
            return false
        }
        if now > deadline {
            pendingTabBarAppeared = nil
            pendingDeadline = nil
            return false
        }
        let expectedDirection = appeared ? (deltaHeight < 0) : (deltaHeight > 0)
        guard expectedDirection, abs(deltaHeight) >= 32, abs(deltaHeight) <= 76 else {
            return false
        }
        pendingTabBarAppeared = nil
        pendingDeadline = nil
        return true
    }
}

struct ChatPlatformScrollTracker: UIViewRepresentable {
    let tabID: String
    let initialScrollState: MacTabScrollState?
    let isContentReady: Bool
    let hasActiveJumpTarget: Bool
    var scrollToBottomTrigger: UInt64 = 0
    var reduceMotion: Bool = false
    var isTabBarVisible: Bool = false
    var onReanchorBottom: (() -> Void)? = nil
    let onScrollStateChanged: (MacTabScrollState) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    func makeUIView(context: Context) -> ObserverUIView {
        let view = ObserverUIView()
        view.isUserInteractionEnabled = false
        view.backgroundColor = .clear
        let coordinator = context.coordinator
        view.onAttached = { [weak coordinator, weak view] in
            guard let view else { return }
            coordinator?.attachIfNeeded(to: view)
        }
        return view
    }

    func updateUIView(_ uiView: ObserverUIView, context: Context) {
        context.coordinator.parent = self
        context.coordinator.recordTabBarVisibilityIfNeeded()
        context.coordinator.attachIfNeeded(to: uiView)
        context.coordinator.handleScrollToBottomTriggerIfNeeded()
        context.coordinator.restoreIfReady()
    }

    static func dismantleUIView(_ uiView: ObserverUIView, coordinator: Coordinator) {
        uiView.onAttached = nil
        coordinator.detach()
    }

    @MainActor
    final class ObserverUIView: UIView {
        var onAttached: (@MainActor () -> Void)?

        override func didMoveToSuperview() {
            super.didMoveToSuperview()
            onAttached?()
        }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            onAttached?()
        }
    }

    @MainActor
    final class Coordinator: NSObject {
        var parent: ChatPlatformScrollTracker
        private weak var scrollView: UIScrollView?
        private var offsetObservation: NSKeyValueObservation?
        private var boundsObservation: NSKeyValueObservation?
        private var contentSizeObservation: NSKeyValueObservation?
        private var settleWorkItem: DispatchWorkItem?
        private var settleState = NativeChatBottomSettleState()
        private var lastTrackedTabID: String?
        private var lastScrollToBottomTrigger: UInt64
        private var lastBoundsHeight: CGFloat?
        private var tabBarCompensation: ChatTabBarScrollCompensationState
        private var lastPinnedToBottom: Bool
        private var hasRestoredCurrentTab = false
        private var isApplyingProgrammaticScroll = false
        private var restoreAttempts = 0

        init(parent: ChatPlatformScrollTracker) {
            self.parent = parent
            self.lastTrackedTabID = parent.tabID
            self.lastScrollToBottomTrigger = parent.scrollToBottomTrigger
            self.lastPinnedToBottom = parent.initialScrollState?.isPinnedToBottom ?? true
            self.tabBarCompensation = ChatTabBarScrollCompensationState(
                initialTabBarVisible: parent.isTabBarVisible
            )
            super.init()
        }

        func recordTabBarVisibilityIfNeeded() {
            tabBarCompensation.recordTabBarVisibility(parent.isTabBarVisible)
        }

        func attachIfNeeded(to view: UIView) {
            if lastTrackedTabID != parent.tabID {
                lastTrackedTabID = parent.tabID
                cancelSettle(userInterrupted: false)
                hasRestoredCurrentTab = false
                restoreAttempts = 0
                lastBoundsHeight = nil
                lastPinnedToBottom = parent.initialScrollState?.isPinnedToBottom ?? true
                tabBarCompensation.reset(tabBarVisible: parent.isTabBarVisible)
            }
            guard let found = Self.findEnclosingScrollView(from: view) else { return }
            if scrollView === found {
                restoreIfReady()
                return
            }
            detach()
            scrollView = found
            lastBoundsHeight = found.bounds.size.height
            found.panGestureRecognizer.addTarget(self, action: #selector(handlePanGestureChanged(_:)))
            offsetObservation = found.observe(\.contentOffset, options: [.new]) { [weak self] _, _ in
                Task { @MainActor [weak self] in
                    self?.handleOffsetChanged()
                }
            }
            boundsObservation = found.observe(\.bounds, options: [.new]) { [weak self] _, _ in
                Task { @MainActor [weak self] in
                    self?.handleBoundsChanged()
                }
            }
            contentSizeObservation = found.observe(\.contentSize, options: [.new]) { [weak self] _, _ in
                Task { @MainActor [weak self] in
                    self?.handleContentSizeChanged()
                }
            }
            restoreIfReady()
        }

        func detach() {
            cancelSettle(userInterrupted: false)
            if let scrollView {
                scrollView.panGestureRecognizer.removeTarget(self, action: #selector(handlePanGestureChanged(_:)))
            }
            offsetObservation?.invalidate()
            offsetObservation = nil
            boundsObservation?.invalidate()
            boundsObservation = nil
            contentSizeObservation?.invalidate()
            contentSizeObservation = nil
            lastBoundsHeight = nil
            scrollView = nil
        }

        @objc private func handlePanGestureChanged(_ gesture: UIPanGestureRecognizer) {
            switch gesture.state {
            case .began, .changed:
                cancelSettle(userInterrupted: true)
            default:
                break
            }
        }

        private static func findEnclosingScrollView(from view: UIView) -> UIScrollView? {
            var cursor = view.superview
            while let current = cursor {
                if let sv = current as? UIScrollView {
                    return sv
                }
                cursor = current.superview
            }
            return nil
        }

        private func scrollMetrics(for scrollView: UIScrollView) -> (
            minY: CGFloat,
            maxY: CGFloat,
            viewportHeight: Double,
            docHeight: Double,
            maxOffset: Double,
            offsetFromTop: Double,
            distanceFromBottom: Double
        ) {
            let insets = scrollView.adjustedContentInset
            let minY = -insets.top
            let viewportHeightCG = scrollView.bounds.height - insets.top - insets.bottom
            let rawMaxY = scrollView.contentSize.height - viewportHeightCG - insets.top
            let maxY = rawMaxY.isFinite ? max(minY, rawMaxY) : minY
            let viewportHeight = viewportHeightCG.isFinite ? Double(viewportHeightCG) : 0
            let docHeight = scrollView.contentSize.height.isFinite ? Double(scrollView.contentSize.height) : 0
            let maxOffset = max(0, docHeight - viewportHeight)
            let rawOffsetFromTop = Double(scrollView.contentOffset.y + insets.top)
            let offsetFromTop = rawOffsetFromTop.isFinite ? max(0, rawOffsetFromTop) : 0
            let distanceFromBottom = max(0, maxOffset - offsetFromTop)
            return (minY, maxY, viewportHeight, docHeight, maxOffset, offsetFromTop, distanceFromBottom)
        }

        private func isUserInteracting(with scrollView: UIScrollView) -> Bool {
            scrollView.isDragging || scrollView.isTracking
        }

        private func cancelSettle(userInterrupted: Bool) {
            settleWorkItem?.cancel()
            settleWorkItem = nil
            settleState.cancel(userInterrupted: userInterrupted)
        }

        private func applyDirectScroll(
            to scrollView: UIScrollView,
            targetY: CGFloat,
            animated: Bool,
            clearGuardSynchronously: Bool = false
        ) {
            isApplyingProgrammaticScroll = true
            scrollView.setContentOffset(
                CGPoint(x: scrollView.contentOffset.x, y: targetY),
                animated: animated
            )
            if clearGuardSynchronously {
                isApplyingProgrammaticScroll = false
            } else {
                DispatchQueue.main.async { [weak self] in
                    self?.isApplyingProgrammaticScroll = false
                }
            }
        }

        private func beginBottomSettle(
            on scrollView: UIScrollView,
            reason: NativeChatBottomSettleReason,
            animateInitialJump: Bool,
            killMomentumFirst: Bool
        ) {
            if killMomentumFirst && scrollView.isDecelerating {
                applyDirectScroll(
                    to: scrollView,
                    targetY: scrollView.contentOffset.y,
                    animated: false,
                    clearGuardSynchronously: true
                )
            }
            let metrics = scrollMetrics(for: scrollView)
            let now = ProcessInfo.processInfo.systemUptime
            settleState.begin(
                now: now,
                contentHeight: metrics.docHeight,
                reason: reason,
                animateInitialJump: animateInitialJump
            )
            // On SwiftUI `LazyVStack` transcripts, never call `UIScrollView.setContentOffset(maxY)`
            // directly: `contentSize.height` is only an estimate for off-screen rows, so jumping to
            // `maxY` lands on unmaterialized space (blank screen). Re-anchor via `ScrollViewProxy`,
            // deferred off `updateUIView` / KVO callbacks to avoid re-entrant AttributeGraph mutations.
            if let onReanchorBottom = parent.onReanchorBottom {
                DispatchQueue.main.async { [weak self] in
                    guard let self,
                          self.parent.isContentReady,
                          let sv = self.scrollView,
                          !self.isUserInteracting(with: sv) else { return }
                    onReanchorBottom()
                }
            } else {
                applyDirectScroll(
                    to: scrollView,
                    targetY: metrics.maxY,
                    animated: animateInitialJump
                )
            }
            lastPinnedToBottom = true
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
            guard parent.isContentReady, let scrollView else {
                cancelSettle(userInterrupted: false)
                return
            }
            let now = ProcessInfo.processInfo.systemUptime
            let metrics = scrollMetrics(for: scrollView)
            let decision = settleState.evaluateTimerCheck(
                now: now,
                contentHeight: metrics.docHeight,
                distanceFromBottom: metrics.distanceFromBottom,
                isUserInteracting: isUserInteracting(with: scrollView)
            )
            switch decision {
            case .inactive:
                break
            case .wait(let delaySeconds):
                scheduleSettleCheck(after: delaySeconds)
            case .reapply(let delaySeconds):
                if let onReanchorBottom = parent.onReanchorBottom {
                    DispatchQueue.main.async { [weak self] in
                        guard let self,
                              self.parent.isContentReady,
                              let sv = self.scrollView,
                              !self.isUserInteracting(with: sv) else { return }
                        onReanchorBottom()
                    }
                } else {
                    applyDirectScroll(to: scrollView, targetY: metrics.maxY, animated: false)
                }
                lastPinnedToBottom = true
                parent.onScrollStateChanged(MacTabScrollState(
                    scrollOffsetY: metrics.maxOffset,
                    isPinnedToBottom: true
                ))
                scheduleSettleCheck(after: delaySeconds)
            case .expired:
                handleOffsetChanged()
            }
        }

        func restoreIfReady() {
            guard !hasRestoredCurrentTab,
                  parent.isContentReady,
                  !parent.hasActiveJumpTarget,
                  let scrollView else {
                return
            }
            let now = ProcessInfo.processInfo.systemUptime
            if settleState.isActive(at: now) {
                hasRestoredCurrentTab = true
                return
            }
            guard let saved = parent.initialScrollState,
                  !saved.isPinnedToBottom,
                  let savedTop = saved.scrollOffsetY else {
                hasRestoredCurrentTab = true
                if !isUserInteracting(with: scrollView) {
                    beginBottomSettle(
                        on: scrollView,
                        reason: .initialOpen,
                        animateInitialJump: false,
                        killMomentumFirst: false
                    )
                }
                return
            }
            let insets = scrollView.adjustedContentInset
            let viewportHeight = Double(scrollView.bounds.height - insets.top - insets.bottom)
            let docHeight = Double(scrollView.contentSize.height)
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
            lastPinnedToBottom = false
            applyDirectScroll(
                to: scrollView,
                targetY: CGFloat(clampedTop) - insets.top,
                animated: false
            )
        }

        func handleScrollToBottomTriggerIfNeeded() {
            guard parent.scrollToBottomTrigger != lastScrollToBottomTrigger else { return }
            lastScrollToBottomTrigger = parent.scrollToBottomTrigger
            guard let scrollView else { return }
            hasRestoredCurrentTab = true
            beginBottomSettle(
                on: scrollView,
                reason: .userJumpToBottom,
                animateInitialJump: !parent.reduceMotion,
                killMomentumFirst: true
            )
        }

        private func handleContentSizeChanged() {
            guard parent.isContentReady, let scrollView else { return }
            let now = ProcessInfo.processInfo.systemUptime
            let metrics = scrollMetrics(for: scrollView)
            guard settleState.shouldReapplyOnContentResize(
                now: now,
                newContentHeight: metrics.docHeight,
                distanceFromBottom: metrics.distanceFromBottom,
                isUserInteracting: isUserInteracting(with: scrollView)
            ) else {
                return
            }
            if let onReanchorBottom = parent.onReanchorBottom {
                DispatchQueue.main.async { [weak self] in
                    guard let self,
                          self.parent.isContentReady,
                          let sv = self.scrollView,
                          !self.isUserInteracting(with: sv) else { return }
                    onReanchorBottom()
                }
            } else {
                applyDirectScroll(to: scrollView, targetY: metrics.maxY, animated: false)
            }
            lastPinnedToBottom = true
            parent.onScrollStateChanged(MacTabScrollState(
                scrollOffsetY: metrics.maxOffset,
                isPinnedToBottom: true
            ))
            let remaining = max(0.01, settleState.deadline - now)
            scheduleSettleCheck(after: min(NativeChatBottomSettleState.timerPollIntervalSeconds, remaining))
        }

        private func handleOffsetChanged() {
            guard parent.isContentReady,
                  let scrollView else {
                return
            }
            let now = ProcessInfo.processInfo.systemUptime
            let interacting = isUserInteracting(with: scrollView)
            if interacting {
                cancelSettle(userInterrupted: true)
            }
            guard !isApplyingProgrammaticScroll else { return }
            let metrics = scrollMetrics(for: scrollView)
            let pinnedToBottom = NativeChatLatestScrollPolicy.isPinnedToBottom(
                documentHeight: metrics.docHeight,
                viewportHeight: metrics.viewportHeight,
                distanceFromBottom: metrics.distanceFromBottom
            )
            if !pinnedToBottom && settleState.shouldSuppressUnpin(at: now, isUserInteracting: interacting) {
                return
            }
            lastPinnedToBottom = pinnedToBottom
            parent.onScrollStateChanged(MacTabScrollState(
                scrollOffsetY: metrics.offsetFromTop,
                isPinnedToBottom: pinnedToBottom
            ))
        }

        /// Compensates `contentOffset.y` strictly when the session tab bar appears or
        /// disappears above the transcript so visible content does not jump vertically
        /// on screen, while ignoring composer line growth and other height changes (PA-445).
        private func handleBoundsChanged() {
            guard let scrollView else { return }
            let newHeight = scrollView.bounds.size.height
            defer { lastBoundsHeight = newHeight }
            guard let oldHeight = lastBoundsHeight,
                  hasRestoredCurrentTab,
                  parent.isContentReady,
                  !isApplyingProgrammaticScroll,
                  !scrollView.isDragging,
                  !scrollView.isTracking,
                  !scrollView.isDecelerating else {
                return
            }
            let deltaH = newHeight - oldHeight
            guard tabBarCompensation.shouldCompensate(deltaHeight: Double(deltaH)) else {
                return
            }
            let insets = scrollView.adjustedContentInset
            let minY = -insets.top
            let viewportHeight = scrollView.bounds.height - insets.top - insets.bottom
            let maxY = max(minY, scrollView.contentSize.height - viewportHeight - insets.top)
            let currentOffsetFromTop = scrollView.contentOffset.y + insets.top

            let targetY: CGFloat
            if lastPinnedToBottom {
                targetY = maxY
            } else if currentOffsetFromTop >= 4 {
                targetY = min(max(minY, scrollView.contentOffset.y - deltaH), maxY)
            } else {
                return
            }
            guard abs(targetY - scrollView.contentOffset.y) >= 0.5 else { return }
            applyDirectScroll(to: scrollView, targetY: targetY, animated: false)
        }
    }
}

// MARK: - iOS/iPadOS Window Size Observer

struct ChatPlatformWindowHeightReader: View {
    let onSizeChange: (CGSize) -> Void

    var body: some View {
        GeometryReader { geo in
            Color.clear
                .onAppear {
                    report(geo.size)
                }
                .onChange(of: geo.size) { _, newSize in
                    report(newSize)
                }
        }
    }

    private func report(_ size: CGSize) {
        guard size.width.isFinite, size.height.isFinite, size.width > 0, size.height > 0 else { return }
        onSizeChange(size)
    }
}

// MARK: - iOS/iPadOS Sandboxed Off-Screen WKWebView Host (Mermaid & KaTeX)

@MainActor
final class ChatPlatformRichWebHost {
    private var hostContainer: UIView?
    private(set) var webView: WKWebView?

    func attach(webView: WKWebView) {
        teardown()
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.underPageBackgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        webView.scrollView.isScrollEnabled = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.isUserInteractionEnabled = false
        webView.accessibilityElementsHidden = true

        // Place inside the key window's coordinate space behind the opaque root view
        // (index 0, alpha 0.01) and below the top safe area (y: 100) so WebKit's
        // RemoteLayerTree actively composites frames for `WKWebView.takeSnapshot`
        // without status-bar safe-area inset artifacts.
        let container = UIView(frame: CGRect(x: 0, y: 100, width: 680, height: 800))
        container.backgroundColor = .clear
        container.isOpaque = false
        container.alpha = 0.01
        container.isUserInteractionEnabled = false
        container.accessibilityElementsHidden = true
        container.addSubview(webView)
        webView.frame = container.bounds

        if let window = ChatActiveWindowFinder.keyWindow() {
            window.insertSubview(container, at: 0)
        }

        self.hostContainer = container
        self.webView = webView
    }

    func resize(width: CGFloat, height: CGFloat) {
        guard let webView else { return }
        if hostContainer?.superview == nil, let window = ChatActiveWindowFinder.keyWindow(), let hostContainer {
            window.insertSubview(hostContainer, at: 0)
        }
        hostContainer?.frame = CGRect(x: 0, y: 100, width: width, height: height)
        webView.frame = CGRect(x: 0, y: 0, width: width, height: height)
        webView.scrollView.contentInset = .zero
        webView.scrollView.contentOffset = .zero
        webView.setNeedsLayout()
        webView.layoutIfNeeded()
    }

    func takeSnapshot(clampedW: Double, clampedH: Double) async -> ChatPlatformImage? {
        guard let webView else { return nil }
        let snapConfig = WKSnapshotConfiguration()
        snapConfig.rect = CGRect(x: 0, y: 0, width: clampedW, height: clampedH)
        snapConfig.afterScreenUpdates = true
        // On iOS, `snapshotWidth` is in points and WKWebView multiplies by display scale
        // automatically, so passing `clampedW` yields a crisp 2x/3x Retina UIImage whose
        // logical `.size` matches `(clampedW, clampedH)` 1:1.
        snapConfig.snapshotWidth = NSNumber(value: clampedW)

        let imageBox: RichRendererMainActorBox<UIImage?> = await withCheckedContinuation { cont in
            webView.takeSnapshot(with: snapConfig) { image, _ in
                cont.resume(returning: RichRendererMainActorBox(value: image))
            }
        }
        guard let rawImage = imageBox.value else { return nil }
        return ChatPlatformImageOps.applyingLogicalSize(
            CGSize(width: clampedW, height: clampedH),
            to: rawImage
        )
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
        hostContainer?.removeFromSuperview()
        hostContainer = nil
        webView = nil
    }
}
#endif
