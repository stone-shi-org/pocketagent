#if canImport(UIKit)
import Combine
import Foundation
import PocketAgentCore
import SwiftUI
import UIKit

// MARK: - Wide iPad Layout Policy (PA-443)

/// Pure layout, gesture, and visibility rules for the redesigned regular-width iPad
/// shell (PA-443). Kept free of SwiftUI view state so every rule can be directly
/// unit-tested in `PocketAgentCoreTests`.
public enum IPadWideLayoutPolicy {
    /// Fixed height of the single-row iPad toolbar (accommodates 44x44 pt touch targets
    /// with balanced vertical breathing room and never overlaps the status bar).
    public static let toolbarHeight: CGFloat = 56
    public static let tabBarHeight: CGFloat = 52
    public static let sidebarLeadingPadding: CGFloat = 10
    public static let sidebarTopPadding: CGFloat = 6
    public static let sidebarBottomPadding: CGFloat = 10
    public static let sidebarDetailGap: CGFloat = 6
    public static let sidebarCornerRadius: CGFloat = 18
    public static let minTapTargetSize: CGFloat = 44
    /// Minimum landscape window width for the sidebar to dock beside detail content
    /// (PA-445). Below this width even in landscape, the sidebar yields to an overlay
    /// (after the inspector has already yielded to a sheet at `wideIPadMinDockedDetailWidth`).
    public static let minSidebarDockedWindowWidth: CGFloat = 760
    /// Interactive horizontal drag target width centered on the 1 pt inspector seam (PA-445).
    public static let inspectorDividerHitWidth: CGFloat = 44
    public static let inspectorDividerVisualWidth: CGFloat = 1
    public static let edgeSwipeActivationWidth: CGFloat = 24
    public static let edgeSwipeCommitDistance: CGFloat = 60
    public static let edgeSwipeCommitPredictedDistance: CGFloat = 120

    /// The redesigned Mac-style iPad layout activates strictly on iPad when the window
    /// has regular horizontal size class, Native Fast-Path is enabled, a server profile
    /// is active, App Lock is inactive, and the shell is not showing WebView auth login
    /// or disabled Fast-Path.
    public static func usesWideIPadLayout(
        isPad: Bool,
        isRegularHorizontalSizeClass: Bool,
        isFastPathEnabled: Bool,
        hasActiveProfile: Bool,
        isLocked: Bool,
        activeSurface: FastPathSurface
    ) -> Bool {
        guard isPad,
              isRegularHorizontalSizeClass,
              isFastPathEnabled,
              hasActiveProfile,
              !isLocked else {
            return false
        }
        switch activeSurface {
        case .native:
            return true
        case .webView(let reason):
            return reason != .fastPathDisabled && reason != .authRequired
        }
    }

    public static func isLandscape(size: CGSize) -> Bool {
        size.width > size.height
    }

    /// True when the window is in landscape and wide enough to dock the sidebar
    /// alongside detail content without squeezing chat below a readable column (PA-445).
    public static func canDockSidebar(containerSize: CGSize) -> Bool {
        isLandscape(size: containerSize) && containerSize.width >= minSidebarDockedWindowWidth
    }

    /// Sidebar width matching macOS's 280 pt ideal width, adapting cleanly on narrower
    /// regular-width iPad Split View windows (e.g. 678 pt) while staying roomy on 11"/13".
    public static func sidebarWidth(forContainerWidth containerWidth: CGFloat) -> CGFloat {
        guard containerWidth > 0 else { return 280 }
        let proportional = containerWidth * 0.28
        return min(288, max(252, proportional.rounded()))
    }

    /// Horizontal inset reserved for the docked sidebar in landscape when open and wide
    /// enough to dock. In portrait, narrow windows, or when hidden, returns 0.
    public static func dockedLeadingInset(
        containerSize: CGSize,
        isSidebarOpen: Bool
    ) -> CGFloat {
        guard canDockSidebar(containerSize: containerSize), isSidebarOpen else { return 0 }
        return sidebarLeadingPadding + sidebarWidth(forContainerWidth: containerSize.width) + sidebarDetailGap
    }

    /// Resolves whether the Workspace Inspector docks beside detail content or presents
    /// as a sheet in the wide iPad layout (PA-445).
    ///
    /// Responsive priority:
    /// 1. 11-inch iPad landscape (1180 pt): sidebar docked (~304 pt) + detail (~876 pt >= 660 pt)
    ///    -> sidebar, chat, and inspector all fit together at default widths.
    /// 2. Smaller landscape windows (e.g. 760–950 pt): detail shrinks below 660 pt while
    ///    sidebar stays docked -> **inspector gives way first** (sheet).
    /// 3. Even smaller landscape windows (< 760 pt) or portrait: **sidebar gives way next**
    ///    (overlay), and portrait always uses a sheet for the inspector.
    public static func inspectorPresentationMode(
        containerSize: CGSize,
        isSidebarOpen: Bool
    ) -> WorkspaceSplitPresentationMode {
        let leadingInset = dockedLeadingInset(
            containerSize: containerSize,
            isSidebarOpen: isSidebarOpen
        )
        let detailWidth = max(0, containerSize.width - leadingInset)
        return WorkspaceSplitLayoutCalculator.wideIPadPresentationMode(
            isLandscape: isLandscape(size: containerSize),
            detailWidth: Double(detailWidth)
        )
    }

    /// Left-edge swipe to reveal the hidden sidebar is enabled only on safe native views
    /// when unlocked, closed, and without modal overlays. Strictly disabled on Terminal
    /// (PTY trackpad/selection), Full Web (web Ink, PDF.js, xterm.js, `/code/`, web
    /// swipe-back), and Notes (internal vault sidebar & PDF/Ink workflows).
    public static func allowsSidebarEdgeSwipe(
        surface: MacToolbarSurfaceKind,
        isLocked: Bool,
        isSidebarOpen: Bool,
        hasModalOverlay: Bool
    ) -> Bool {
        guard !isLocked, !isSidebarOpen, !hasModalOverlay else { return false }
        switch surface {
        case .terminal, .fullWeb, .notes:
            return false
        case .codingSession, .plannerChat, .conversation, .docWorkspace, .missionControl, .home, .onboarding:
            return true
        }
    }

    /// Picking a destination row automatically closes the overlaid sidebar in portrait
    /// while leaving the docked sidebar open in landscape.
    public static func shouldCloseSidebarAfterSelection(isLandscape: Bool) -> Bool {
        !isLandscape
    }

    /// Surfaces that host a Workspace Inspector in the wide iPad toolbar.
    /// Includes Full Web so the inspector and resizable divider work cleanly across
    /// chat, terminal, and web content (PA-445).
    public static func supportsInspector(for surface: MacToolbarSurfaceKind) -> Bool {
        switch surface {
        case .codingSession, .plannerChat, .conversation, .terminal, .fullWeb:
            return true
        case .notes, .docWorkspace, .missionControl, .home, .onboarding:
            return false
        }
    }
}

// MARK: - Sidebar Visibility State Machine

/// Per-window sidebar open/closed state for the wide iPad layout.
///
/// - Landscape starts open and can be toggled closed.
/// - Portrait starts hidden behind the toolbar button / edge swipe and closes after
///   picking a navigation row.
/// - Rotating landscape -> portrait hides the sidebar; rotating portrait -> landscape
///   opens it again.
public struct IPadSidebarVisibilityState: Equatable, Sendable {
    public private(set) var isOpen: Bool
    public private(set) var lastOrientationWasLandscape: Bool?

    public init(isLandscape: Bool) {
        self.isOpen = isLandscape
        self.lastOrientationWasLandscape = isLandscape
    }

    public init() {
        self.isOpen = false
        self.lastOrientationWasLandscape = nil
    }

    /// Updates visibility when the container transitions between docked-capable
    /// landscape and overlay-only (portrait or narrow landscape) states.
    /// Same-mode resizes preserve the user's current open/closed choice.
    public mutating func applyOrientation(isLandscape: Bool) {
        applyDockCapability(canDockSidebar: isLandscape)
    }

    public mutating func applyDockCapability(canDockSidebar: Bool) {
        if let previous = lastOrientationWasLandscape {
            guard previous != canDockSidebar else { return }
        }
        lastOrientationWasLandscape = canDockSidebar
        isOpen = canDockSidebar
    }

    public mutating func toggle() {
        isOpen.toggle()
    }

    public mutating func open() {
        isOpen = true
    }

    public mutating func close() {
        isOpen = false
    }

    public mutating func handleNavigationSelection(isLandscape: Bool) {
        if IPadWideLayoutPolicy.shouldCloseSidebarAfterSelection(isLandscape: isLandscape) {
            isOpen = false
        }
    }

    public mutating func reset(isLandscape: Bool) {
        lastOrientationWasLandscape = isLandscape
        isOpen = isLandscape
    }
}

// MARK: - Strictly Memory-Only Per-Window Chat Scroll Memory

/// Retains each open chat's last visible timeline anchor ID strictly in RAM so
/// rotating, resizing, or moving between wide (regular) and narrow (compact) iPad
/// windows restores the exact scroll position without persisting anything to disk.
@MainActor
public final class NativeChatScrollMemory: ObservableObject {
    public static let bottomAnchorID = "nativeChat.bottomAnchor"

    private var anchorByTargetID: [String: String] = [:]
    private var tabScrollByTargetID: [String: MacTabScrollState] = [:]

    public init() {}

    public func save(anchorID: String?, for targetID: String) {
        guard !targetID.isEmpty else { return }
        if let anchorID, !anchorID.isEmpty {
            anchorByTargetID[targetID] = anchorID
        } else {
            anchorByTargetID.removeValue(forKey: targetID)
        }
    }

    public func anchorID(for targetID: String) -> String? {
        anchorByTargetID[targetID]
    }

    public func save(tabScrollState: MacTabScrollState, for targetID: String) {
        guard !targetID.isEmpty else { return }
        tabScrollByTargetID[targetID] = tabScrollState
    }

    public func tabScrollState(for targetID: String) -> MacTabScrollState? {
        tabScrollByTargetID[targetID]
    }

    public var count: Int {
        max(anchorByTargetID.count, tabScrollByTargetID.count)
    }

    public func clear(targetID: String) {
        anchorByTargetID.removeValue(forKey: targetID)
        tabScrollByTargetID.removeValue(forKey: targetID)
    }

    public func clearAll() {
        anchorByTargetID.removeAll()
        tabScrollByTargetID.removeAll()
    }
}

// MARK: - iPad Shared Chat Hardware Keyboard & Floating Keyboard Policy (PA-444)

/// Pure, testable decision rules for iPad composer hardware Return handling, CJK IME
/// safety, and floating/split on-screen keyboard clearance.
public enum IPadComposerKeyboardPolicy {
    public enum HardwareReturnDecision: Equatable, Sendable {
        case submitDraft
        case confirmSlashPicker
        case confirmMentionPicker
        case passToSystem
    }

    /// Resolves a hardware keyboard Return / Keypad Enter press on iPadOS:
    /// - During CJK / dead-key composition (`hasMarkedText == true`): ALWAYS `.passToSystem`
    ///   so Return confirms the candidate and never sends.
    /// - With Shift or any other modifier (`Shift-Return` adds a line): `.passToSystem`.
    /// - Unmodified hardware Return: confirms open slash/mention picker, else `.submitDraft`.
    /// (On-screen software keyboard taps never invoke `pressesBegan` and always insert a newline.)
    public static func resolveHardwareReturn(
        hasMarkedText: Bool,
        hasShiftModifier: Bool,
        hasOtherModifiers: Bool,
        isSlashPickerOpen: Bool,
        isMentionPickerOpen: Bool
    ) -> HardwareReturnDecision {
        guard !hasMarkedText, !hasShiftModifier, !hasOtherModifiers else {
            return .passToSystem
        }
        if isSlashPickerOpen {
            return .confirmSlashPicker
        }
        if isMentionPickerOpen {
            return .confirmMentionPicker
        }
        return .submitDraft
    }

    /// Computes extra bottom lift strictly when an undocked (floating or split) keyboard
    /// overlaps the composer's horizontal and bottom region inside `containerFrameInWindow`.
    ///
    /// When the keyboard is docked full-width at the bottom, SwiftUI shrinks the container
    /// above the keyboard via safe-area insets (`containerFrameInWindow.maxY <= keyboardFrameInWindow.minY`),
    /// so this returns `0` and never double-pads.
    public static func floatingKeyboardExtraLift(
        containerFrameInWindow: CGRect,
        keyboardFrameInWindow: CGRect,
        composerMaxWidth: CGFloat
    ) -> CGFloat {
        guard containerFrameInWindow.width > 1,
              containerFrameInWindow.height > 1,
              keyboardFrameInWindow.width > 1,
              keyboardFrameInWindow.height > 1 else {
            return 0
        }

        // Only lift when the keyboard overlaps the bottom edge of the container
        // (floating/split keyboards placed near the bottom, not dragged to the top).
        let verticalOverlap = containerFrameInWindow.maxY - keyboardFrameInWindow.minY
        guard verticalOverlap > 4 else { return 0 }
        guard keyboardFrameInWindow.maxY >= containerFrameInWindow.maxY - 120 else {
            return 0
        }

        // Check horizontal overlap with the centered composer column.
        let effectiveWidth = min(containerFrameInWindow.width, composerMaxWidth)
        let composerMinX = containerFrameInWindow.midX - effectiveWidth / 2
        let composerMaxX = containerFrameInWindow.midX + effectiveWidth / 2
        let horizontalOverlap = min(composerMaxX, keyboardFrameInWindow.maxX)
            - max(composerMinX, keyboardFrameInWindow.minX)
        guard horizontalOverlap > 8 else { return 0 }

        // Cap lift so the transcript stays readable even on compact heights.
        let maxLift = max(0, containerFrameInWindow.height * 0.55)
        return min(maxLift, ceil(verticalOverlap) + 8)
    }

    /// Resolves the height of the single stable touch-platform bottom-trays `ScrollView`
    /// (`pendingBrowserHelps`, `pendingApprovals`, `queuedPrompts`) so it fits tightly when
    /// small and scrolls smoothly above the on-screen keyboard without swapping view branches
    /// (preserving `AskUserQuestion` `@State` answers and text-field focus across keyboard
    /// show/hide and rotation).
    public static func touchBottomTrayMaxHeight(viewportHeight: CGFloat) -> CGFloat {
        guard viewportHeight.isFinite, viewportHeight > 1 else {
            return 420
        }
        let reserved = viewportHeight - 175
        // On full-height iPad viewports, cap bottom trays at 45% of the transcript viewport
        // so multiple approval/question cards scroll inside the tray without crowding the
        // transcript or pushing the floating "Latest" pill into the toolbar.
        let capped = viewportHeight >= 520 ? min(reserved, floor(viewportHeight * 0.45)) : reserved
        return max(84, capped)
    }

    public static func touchBottomTrayHeight(
        contentHeight: CGFloat,
        viewportHeight: CGFloat
    ) -> CGFloat? {
        guard contentHeight.isFinite, contentHeight > 1 else { return nil }
        let cap = touchBottomTrayMaxHeight(viewportHeight: viewportHeight)
        return min(ceil(contentHeight), cap)
    }

    /// Returns `true` strictly when `url` points inside the app sandbox's temporary
    /// directory (where `UIDocumentPickerViewController(..., asCopy: true)` stages copies)
    /// or its `Documents/Inbox` directory, so cleanup can delete picked copies immediately
    /// after reading into RAM without ever risking non-temporary user files.
    public nonisolated static func isTemporaryPickedCopyURL(
        _ url: URL,
        temporaryDirectory: URL = FileManager.default.temporaryDirectory,
        documentsDirectory: URL? = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first
    ) -> Bool {
        guard url.isFileURL else { return false }
        let targetPath = url.standardizedFileURL.resolvingSymlinksInPath().path
        let tempPath = temporaryDirectory.standardizedFileURL.resolvingSymlinksInPath().path
        if isDescendantPath(targetPath, ofDirectoryPath: tempPath) {
            return true
        }
        if let docs = documentsDirectory {
            let inboxPath = docs
                .appendingPathComponent("Inbox", isDirectory: true)
                .standardizedFileURL
                .resolvingSymlinksInPath()
                .path
            if isDescendantPath(targetPath, ofDirectoryPath: inboxPath) {
                return true
            }
        }
        return false
    }

    private nonisolated static func isDescendantPath(
        _ candidatePath: String,
        ofDirectoryPath directoryPath: String
    ) -> Bool {
        let normalizedDir = directoryPath.hasSuffix("/") ? directoryPath : directoryPath + "/"
        return candidatePath.hasPrefix(normalizedDir) && candidatePath.count > normalizedDir.count
    }
}

// MARK: - Web-Matched Sidebar Template Icons (Matching Mac PA-438)

/// Renders the exact 24 px `branch` and `agent-generic` (Pocket Agent robot face)
/// icons from `apps/web/src/components/Icon.tsx` and `MacNativeHomeView.swift` as
/// crisp template `UIImage`s so they follow Dynamic Type, tint color, light/dark,
/// and Increase Contrast identically to SF Symbols.
public struct IPadWebSidebarIcon: View {
    public enum Kind {
        case branch
        case pocketAgent
    }

    public let kind: Kind

    public init(_ kind: Kind) {
        self.kind = kind
    }

    public var body: some View {
        Image(systemName: "folder")
            .hidden()
            .accessibilityHidden(true)
            .overlay {
                Image(uiImage: IPadWebSidebarIconRenderer.templateImage(for: kind))
                    .renderingMode(.template)
                    .resizable()
                    .interpolation(.high)
                    .aspectRatio(1, contentMode: .fit)
            }
    }
}

@MainActor
private enum IPadWebSidebarIconRenderer {
    static let branch: UIImage = makeBranchTemplateImage()
    static let pocketAgent: UIImage = makePocketAgentTemplateImage()

    static func templateImage(for kind: IPadWebSidebarIcon.Kind) -> UIImage {
        switch kind {
        case .branch: return branch
        case .pocketAgent: return pocketAgent
        }
    }

    private static func makeBranchTemplateImage() -> UIImage {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 3.0
        format.opaque = false
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: 24, height: 24), format: format)
        let image = renderer.image { _ in
            UIColor.black.setStroke()

            let path = UIBezierPath()
            path.lineWidth = 1.7
            path.lineCapStyle = .round
            path.lineJoinStyle = .round
            path.append(UIBezierPath(ovalIn: CGRect(x: 7.0 - 2.2, y: 6.0 - 2.2, width: 4.4, height: 4.4)))
            path.append(UIBezierPath(ovalIn: CGRect(x: 7.0 - 2.2, y: 18.0 - 2.2, width: 4.4, height: 4.4)))
            path.append(UIBezierPath(ovalIn: CGRect(x: 17.0 - 2.2, y: 9.0 - 2.2, width: 4.4, height: 4.4)))
            path.move(to: CGPoint(x: 7.0, y: 8.2))
            path.addLine(to: CGPoint(x: 7.0, y: 15.8))
            path.move(to: CGPoint(x: 17.0, y: 11.2))
            path.addCurve(
                to: CGPoint(x: 12.0, y: 15.8),
                controlPoint1: CGPoint(x: 17.0, y: 14.2),
                controlPoint2: CGPoint(x: 14.6, y: 15.5)
            )
            path.stroke()
        }
        return image.withRenderingMode(.alwaysTemplate)
    }

    private static func makePocketAgentTemplateImage() -> UIImage {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 3.0
        format.opaque = false
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: 24, height: 24), format: format)
        let image = renderer.image { _ in
            UIColor.black.setStroke()
            UIColor.black.setFill()

            let stroke = UIBezierPath()
            stroke.lineWidth = 1.7
            stroke.lineCapStyle = .round
            stroke.lineJoinStyle = .round
            stroke.append(
                UIBezierPath(
                    roundedRect: CGRect(x: 5.0, y: 6.0, width: 14.0, height: 12.0),
                    cornerRadius: 3.0
                )
            )
            stroke.move(to: CGPoint(x: 12.0, y: 3.0))
            stroke.addLine(to: CGPoint(x: 12.0, y: 6.0))
            stroke.move(to: CGPoint(x: 3.0, y: 11.0))
            stroke.addLine(to: CGPoint(x: 5.0, y: 11.0))
            stroke.move(to: CGPoint(x: 19.0, y: 11.0))
            stroke.addLine(to: CGPoint(x: 21.0, y: 11.0))
            stroke.move(to: CGPoint(x: 9.0, y: 15.0))
            stroke.addLine(to: CGPoint(x: 15.0, y: 15.0))
            stroke.stroke()

            let leftEye = UIBezierPath(ovalIn: CGRect(x: 9.0 - 1.1, y: 11.0 - 1.1, width: 2.2, height: 2.2))
            let rightEye = UIBezierPath(ovalIn: CGRect(x: 15.0 - 1.1, y: 11.0 - 1.1, width: 2.2, height: 2.2))
            leftEye.fill()
            rightEye.fill()
        }
        return image.withRenderingMode(.alwaysTemplate)
    }
}
#endif
