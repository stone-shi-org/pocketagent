#if canImport(UIKit)
import PocketAgentCore
import SwiftUI
import UIKit

/// Visual & layout style for `NativeWorkspaceSplitView`:
/// - `.legacyCompact`: Original PA-401 split behavior used by iPhone and narrow/compact
///   iPad (`NativeHomeView`).
/// - `.wideIPad`: Redesigned Mac-parity iPad inspector (PA-445) with all 5 tabs
///   (`Info`, `Changes`, `Files`, `Artifacts`, `Terminal`), 1 pt hairline seam +
///   44 pt centered drag handle with visible pill grip, double-tap width reset,
///   VoiceOver adjustable actions, smooth drag over chat/terminal/web, landscape
///   docking vs. portrait/narrow sheet presentation, and per-tab scroll restoration.
public enum WorkspaceSplitStyle: Equatable, Sendable {
    case legacyCompact
    case wideIPad
}

/// Context describing the primary coding session / planner chat / terminal / web route
/// wrapped by `NativeWorkspaceSplitView` so the inspector knows which Info, Changes,
/// Files, Artifacts, and Terminal targets to display (PA-401, PA-445).
public struct WorkspaceSplitContext: Equatable, Sendable {
    public let primaryKind: PrimaryKind
    public let sessionID: String?
    public let hostID: String?
    public let title: String
    public let cwd: String?
    public let diffRequest: DiffViewerOpenRequest?
    public let fileBrowserRequest: FileBrowserOpenRequest?
    public let supportsArtifacts: Bool

    public enum PrimaryKind: Equatable, Sendable {
        case chat
        case terminal
        case web
    }

    public init(
        primaryKind: PrimaryKind,
        sessionID: String?,
        hostID: String?,
        title: String,
        cwd: String?,
        diffRequest: DiffViewerOpenRequest?,
        fileBrowserRequest: FileBrowserOpenRequest?,
        supportsArtifacts: Bool
    ) {
        self.primaryKind = primaryKind
        self.sessionID = sessionID
        self.hostID = hostID
        self.title = title
        self.cwd = cwd
        self.diffRequest = diffRequest
        self.fileBrowserRequest = fileBrowserRequest
        self.supportsArtifacts = supportsArtifacts
    }

    public var availableTabs: [WorkspaceInspectorTab] {
        WorkspaceSplitLayoutCalculator.availableTabs(
            hasGitDiff: diffRequest?.kind == .session,
            hasWorkspaceFiles: fileBrowserRequest != nil,
            hasPairedTerminalCwd: (cwd?.isEmpty == false),
            hasArtifacts: supportsArtifacts && diffRequest != nil
        )
    }

    /// Stable in-memory scope identifier for per-tab scroll restoration across rotation.
    public var scrollScopeID: String {
        let kindTag: String = {
            switch primaryKind {
            case .chat: return "chat"
            case .terminal: return "term"
            case .web: return "web"
            }
        }()
        return "\(kindTag):\(hostID ?? "local"):\(sessionID ?? title)"
    }
}

/// Docked side-by-side IDE Workspace Split Pane (PA-401, extended in PA-445).
///
/// - Wide iPad (`.wideIPad`, PA-445):
///   - Hosts all 5 Mac tabs (`Info`, `Changes`, `Files`, `Artifacts`, `Terminal`).
///   - Landscape with sufficient room (`detailWidth >= 660 pt`): docked on the right
///     with a 1 pt hairline seam, visible capsule divider grip, 44 pt wide drag hit area,
///     double-tap width reset, remembered width, and VoiceOver adjustable resize.
///   - Portrait or smaller windows: presents as a sheet without losing its active tab
///     or scroll position across rotations.
/// - Compact iPhone & narrow iPad Split View (`.legacyCompact`): preserves existing
///   PA-401 split/sheet behavior unchanged.
/// - Strictly memory-only; hidden and wiped immediately on App Lock.
public struct NativeWorkspaceSplitView<PrimaryContent: View>: View {
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    @ObservedObject public var inspectorStore: WorkspaceInspectorStore
    @ObservedObject public var diffStore: NativeDiffViewerStore
    @ObservedObject public var fileBrowserStore: NativeFileBrowserStore
    @ObservedObject public var pairedTerminalStore: NativeTerminalStore
    @ObservedObject public var macroStore: TerminalMacroStore
    @ObservedObject public var homeStore: NativeHomeStore
    @ObservedObject public var appLock: AppLockManager

    public let profile: ServerProfile
    public let context: WorkspaceSplitContext
    public let launcherService: NativeSessionLauncherService
    public let style: WorkspaceSplitStyle
    public let isWideIPadLandscape: Bool
    public let wideIPadPresentationModeOverride: WorkspaceSplitPresentationMode?
    public let isInspectorSupported: Bool
    public let infoTabContent: ((_ isSheet: Bool) -> AnyView)?
    public let onDockedInspectorInsetChanged: ((CGFloat) -> Void)?
    public let onDockedPresentationChanged: ((Bool) -> Void)?
    public let onPerformDeferredInspectorAction: ((WorkspaceInspectorDeferredAction) -> Void)?
    public let onAskAgent: (DiffViewerAskAgentPayload) -> DiffViewerAskAgentDeliveryOutcome
    public let onOpenWorktreeManager: (String?, String?) -> Void
    public let onOpenWebRoute: (String, WebViewHandoffReason) -> Void
    public let onOpenMacroEditor: () -> Void
    public let onShowToast: (NativeToastPayload) -> Void
    public let onRequestCollapseOuterSidebar: (() -> Void)?
    public let primaryContent: () -> PrimaryContent

    private var splitCoordSpace: String { "workspaceSplit.root" }

    @State private var containerSize: CGSize = .zero
    @State private var dragStartRatio: Double?
    @State private var isDraggingDivider: Bool = false
    @State private var isHoveringDivider: Bool = false
    @State private var awaitingSidebarCollapseForDock: Bool = false
    @State private var isSheetPresented: Bool = false
    @State private var isProgrammaticSheetDismiss: Bool = false

    public init(
        inspectorStore: WorkspaceInspectorStore,
        diffStore: NativeDiffViewerStore,
        fileBrowserStore: NativeFileBrowserStore,
        pairedTerminalStore: NativeTerminalStore,
        macroStore: TerminalMacroStore = .shared,
        homeStore: NativeHomeStore,
        appLock: AppLockManager,
        profile: ServerProfile,
        context: WorkspaceSplitContext,
        launcherService: NativeSessionLauncherService,
        style: WorkspaceSplitStyle = .legacyCompact,
        isWideIPadLandscape: Bool = false,
        wideIPadPresentationModeOverride: WorkspaceSplitPresentationMode? = nil,
        isInspectorSupported: Bool = true,
        infoTabContent: ((_ isSheet: Bool) -> AnyView)? = nil,
        onDockedInspectorInsetChanged: ((CGFloat) -> Void)? = nil,
        onDockedPresentationChanged: ((Bool) -> Void)? = nil,
        onPerformDeferredInspectorAction: ((WorkspaceInspectorDeferredAction) -> Void)? = nil,
        onAskAgent: @escaping (DiffViewerAskAgentPayload) -> DiffViewerAskAgentDeliveryOutcome,
        onOpenWorktreeManager: @escaping (String?, String?) -> Void,
        onOpenWebRoute: @escaping (String, WebViewHandoffReason) -> Void,
        onOpenMacroEditor: @escaping () -> Void,
        onShowToast: @escaping (NativeToastPayload) -> Void,
        onRequestCollapseOuterSidebar: (() -> Void)? = nil,
        @ViewBuilder primaryContent: @escaping () -> PrimaryContent
    ) {
        self.inspectorStore = inspectorStore
        self.diffStore = diffStore
        self.fileBrowserStore = fileBrowserStore
        self.pairedTerminalStore = pairedTerminalStore
        self.macroStore = macroStore
        self.homeStore = homeStore
        self.appLock = appLock
        self.profile = profile
        self.context = context
        self.launcherService = launcherService
        self.style = style
        self.isWideIPadLandscape = isWideIPadLandscape
        self.wideIPadPresentationModeOverride = wideIPadPresentationModeOverride
        self.isInspectorSupported = isInspectorSupported
        self.infoTabContent = infoTabContent
        self.onDockedInspectorInsetChanged = onDockedInspectorInsetChanged
        self.onDockedPresentationChanged = onDockedPresentationChanged
        self.onPerformDeferredInspectorAction = onPerformDeferredInspectorAction
        self.onAskAgent = onAskAgent
        self.onOpenWorktreeManager = onOpenWorktreeManager
        self.onOpenWebRoute = onOpenWebRoute
        self.onOpenMacroEditor = onOpenMacroEditor
        self.onShowToast = onShowToast
        self.onRequestCollapseOuterSidebar = onRequestCollapseOuterSidebar
        self.primaryContent = primaryContent
    }

    private var isPad: Bool {
        UIDevice.current.userInterfaceIdiom == .pad
    }

    private var isDark: Bool {
        colorScheme == .dark
    }

    private var isIncreaseContrast: Bool {
        colorSchemeContrast == .increased
    }

    private var isWideStyle: Bool {
        style == .wideIPad
    }

    private var dividerLayoutWidth: Double {
        isWideStyle
            ? WorkspaceSplitLayoutCalculator.macDividerWidth
            : WorkspaceSplitLayoutCalculator.defaultDividerWidth
    }

    private var presentationMode: WorkspaceSplitPresentationMode {
        if isWideStyle {
            if let override = wideIPadPresentationModeOverride {
                return override
            }
            return WorkspaceSplitLayoutCalculator.wideIPadPresentationMode(
                isLandscape: isWideIPadLandscape,
                detailWidth: Double(containerSize.width)
            )
        }
        return WorkspaceSplitLayoutCalculator.presentationMode(
            isRegularWidth: horizontalSizeClass == .regular,
            containerWidth: Double(containerSize.width),
            isMac: false
        )
    }

    private var isInspectorAllowed: Bool {
        isInspectorSupported
            && AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked: appLock.isLocked)
    }

    private var isDockedVisible: Bool {
        isInspectorAllowed && inspectorStore.isInspectorOpen && presentationMode == .dockedSideBySide
    }

    private var shouldShowSheet: Bool {
        isInspectorAllowed
            && inspectorStore.isInspectorOpen
            && presentationMode == .sheet
            && !awaitingSidebarCollapseForDock
    }

    private var availableTabs: [WorkspaceInspectorTab] {
        if isWideStyle {
            return WorkspaceInspectorTab.macTabs
        }
        var tabs = context.availableTabs
        if infoTabContent != nil && !tabs.contains(.info) {
            tabs.insert(.info, at: 0)
        }
        return tabs
    }

    private var effectiveTab: WorkspaceInspectorTab {
        WorkspaceSplitLayoutCalculator.resolveTab(
            preferred: inspectorStore.selectedTab,
            available: availableTabs
        )
    }

    private var matchingWorkspaceShells: [FleetSessionItem] {
        guard let cwd = context.cwd, !cwd.isEmpty else { return [] }
        return homeStore.shells.filter { shell in
            shell.isLive
                && shell.hostID == context.hostID
                && shell.cwd == cwd
                && shell.sessionID != context.sessionID
        }
    }

    public var body: some View {
        GeometryReader { proxy in
            let totalWidth = Double(proxy.size.width)
            let widths = WorkspaceSplitLayoutCalculator.resolvePaneWidths(
                totalWidth: totalWidth,
                primaryRatio: inspectorStore.primaryRatio,
                dividerWidth: dividerLayoutWidth
            )
            let dockedInset: CGFloat = isDockedVisible
                ? CGFloat(widths.dividerWidth + widths.inspectorWidth)
                : 0

            ZStack(alignment: .topLeading) {
                HStack(spacing: 0) {
                    primaryContent()
                        .frame(
                            width: isDockedVisible ? CGFloat(widths.primaryWidth) : proxy.size.width,
                            height: proxy.size.height
                        )
                        .clipped()
                        .allowsHitTesting(!isDraggingDivider)

                    if isDockedVisible {
                        if isWideStyle {
                            // 1 pt visual seam; the interactive 44 pt hit target overlays
                            // cleanly in the stationary outer ZStack so drags never jitter
                            // or get stolen by chat, terminal, or WKWebView content.
                            Rectangle()
                                .fill(Color.clear)
                                .frame(width: CGFloat(widths.dividerWidth), height: proxy.size.height)
                        } else {
                            legacySplitDividerHandle(totalWidth: totalWidth)
                                .frame(width: CGFloat(widths.dividerWidth), height: proxy.size.height)
                        }

                        inspectorPane(isSheet: false)
                            .frame(width: CGFloat(widths.inspectorWidth), height: proxy.size.height)
                            .clipped()
                            .allowsHitTesting(!isDraggingDivider)
                            .transition(reduceMotion ? .opacity : .move(edge: .trailing))
                            .accessibilityElement(children: .contain)
                            .accessibilityIdentifier("workspaceSplit.dockedInspector")
                    }
                }

                // Transparent full-bounds drag shield while actively dragging the divider so
                // WKWebView, NativeTerminalView, and UIScrollView never steal pointer events.
                if isWideStyle && isDraggingDivider {
                    Color.clear
                        .contentShape(Rectangle())
                        .frame(width: proxy.size.width, height: proxy.size.height)
                        .zIndex(35)
                }

                if isWideStyle && isDockedVisible {
                    wideIPadSplitDividerOverlay(
                        totalWidth: totalWidth,
                        inspectorWidth: widths.inspectorWidth
                    )
                    .frame(
                        width: IPadWideLayoutPolicy.inspectorDividerHitWidth,
                        height: proxy.size.height
                    )
                    .offset(
                        x: max(
                            0,
                            CGFloat(widths.primaryWidth)
                                + CGFloat(widths.dividerWidth) / 2.0
                                - IPadWideLayoutPolicy.inspectorDividerHitWidth / 2.0
                        )
                    )
                    .zIndex(40)
                }
            }
            .coordinateSpace(name: splitCoordSpace)
            .onAppear {
                updateLayoutMetrics(size: proxy.size)
                reportDockedMetrics(isDocked: isDockedVisible, inset: dockedInset)
            }
            .onChange(of: proxy.size) { _, newSize in
                updateLayoutMetrics(size: newSize)
                let nextWidths = WorkspaceSplitLayoutCalculator.resolvePaneWidths(
                    totalWidth: Double(newSize.width),
                    primaryRatio: inspectorStore.primaryRatio,
                    dividerWidth: dividerLayoutWidth
                )
                let nextMode = isWideStyle
                    ? WorkspaceSplitLayoutCalculator.wideIPadPresentationMode(
                        isLandscape: isWideIPadLandscape,
                        detailWidth: Double(newSize.width)
                    )
                    : WorkspaceSplitLayoutCalculator.presentationMode(
                        isRegularWidth: horizontalSizeClass == .regular,
                        containerWidth: Double(newSize.width),
                        isMac: false
                    )
                let nextDocked = isInspectorAllowed && inspectorStore.isInspectorOpen && nextMode == .dockedSideBySide
                reportDockedMetrics(
                    isDocked: nextDocked,
                    inset: nextDocked ? CGFloat(nextWidths.dividerWidth + nextWidths.inspectorWidth) : 0
                )
            }
            .onChange(of: isWideIPadLandscape) { _, _ in
                updateLayoutMetrics(size: proxy.size)
                reportDockedMetrics(isDocked: isDockedVisible, inset: dockedInset)
            }
            .onChange(of: dockedInset) { _, newInset in
                reportDockedMetrics(isDocked: isDockedVisible, inset: newInset)
            }
            .onChange(of: isDockedVisible) { _, docked in
                if !docked {
                    isDraggingDivider = false
                    dragStartRatio = nil
                }
                reportDockedMetrics(isDocked: docked, inset: docked ? dockedInset : 0)
            }
            .onDisappear {
                isDraggingDivider = false
                dragStartRatio = nil
                reportDockedMetrics(isDocked: false, inset: 0)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("workspaceSplit.container")
        .sheet(
            isPresented: $isSheetPresented,
            onDismiss: {
                let wasProgrammatic = isProgrammaticSheetDismiss
                isProgrammaticSheetDismiss = false
                // Only close the inspector when the user interactively dismissed the sheet
                // while still in `.sheet` mode; rotation transitions from `.sheet` -> `.dockedSideBySide`
                // dismiss the sheet programmatically while preserving `isInspectorOpen` and `selectedTab`.
                if !wasProgrammatic && shouldShowSheet {
                    inspectorStore.closeInspector()
                }
                consumeAndRunDeferredActionIfNeeded()
            }
        ) {
            inspectorPane(isSheet: true)
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
        }
        .onAppear {
            syncSheetPresentation(shouldShow: shouldShowSheet)
        }
        .onChange(of: shouldShowSheet) { _, next in
            syncSheetPresentation(shouldShow: next)
        }
        .onChange(of: inspectorStore.isInspectorOpen) { _, isOpen in
            guard isOpen, isInspectorAllowed else {
                awaitingSidebarCollapseForDock = false
                return
            }
            // In wide iPad mode, the inspector gives way to a sheet first before the sidebar
            // ever collapses (PA-445). Only legacy PA-401 mode auto-collapses the sidebar.
            if !isWideStyle,
               WorkspaceSplitLayoutCalculator.shouldAutoCollapseOuterSidebarForDocking(
                   isPad: isPad,
                   isRegularWidth: horizontalSizeClass == .regular,
                   currentDetailWidth: Double(containerSize.width)
               ), let collapse = onRequestCollapseOuterSidebar {
                awaitingSidebarCollapseForDock = true
                collapse()
                Task { @MainActor in
                    try? await Task.sleep(for: .milliseconds(450))
                    awaitingSidebarCollapseForDock = false
                }
            }
            autoBindExistingShellIfNeeded()
        }
        .onChange(of: containerSize.width) { _, newWidth in
            if awaitingSidebarCollapseForDock
                && Double(newWidth) >= WorkspaceSplitLayoutCalculator.minDockedContainerWidth {
                awaitingSidebarCollapseForDock = false
            }
        }
        .onChange(of: effectiveTab) { _, tab in
            if tab == .terminal {
                autoBindExistingShellIfNeeded()
            }
        }
        .onChange(of: context.cwd) { _, newCwd in
            if let bound = inspectorStore.pairedTerminal, bound.cwd != newCwd {
                pairedTerminalStore.disconnectAndWipe()
                inspectorStore.clearPairedTerminal()
            }
            if inspectorStore.isInspectorOpen && effectiveTab == .terminal {
                autoBindExistingShellIfNeeded()
            }
        }
        .onChange(of: appLock.isLocked) { _, locked in
            if locked {
                isDraggingDivider = false
                dragStartRatio = nil
                pairedTerminalStore.disconnectAndWipe()
                diffStore.clearAll()
                fileBrowserStore.clearAll()
                inspectorStore.setLocked(true)
            } else {
                inspectorStore.setLocked(false)
            }
        }
    }

    // MARK: - Wide iPad Resizable Divider (>= 44 pt hit area, visible grip, double-tap reset, VoiceOver)

    private func wideIPadSplitDividerOverlay(
        totalWidth: Double,
        inspectorWidth: Double
    ) -> some View {
        let isActive = isDraggingDivider || isHoveringDivider
        let separatorColor: Color = {
            if isDraggingDivider {
                return Color.accentColor.opacity(isIncreaseContrast ? 0.95 : 0.72)
            }
            if isHoveringDivider {
                return Color(.separator).opacity(isIncreaseContrast ? 1.0 : 0.9)
            }
            return Color(.separator).opacity(isIncreaseContrast ? 0.95 : 0.65)
        }()
        let gripColor: Color = {
            if isDraggingDivider {
                return Color.accentColor
            }
            if isHoveringDivider {
                return Color(.secondaryLabel)
            }
            return Color(.tertiaryLabel).opacity(isIncreaseContrast ? 0.95 : 0.85)
        }()

        return ZStack {
            Rectangle()
                .fill(separatorColor)
                .frame(width: isIncreaseContrast ? 1.5 : 1.0)

            Capsule(style: .continuous)
                .fill(gripColor)
                .frame(width: isActive ? 4.5 : 4.0, height: isActive ? 44 : 36)
                .animation(reduceMotion ? nil : .easeInOut(duration: 0.14), value: isActive)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background {
            IPadResizePointerOverlay(isEnabled: !appLock.isLocked)
        }
        .contentShape(Rectangle())
        .onHover { hovering in
            isHoveringDivider = hovering
        }
        .gesture(
            DragGesture(minimumDistance: 2, coordinateSpace: .named(splitCoordSpace))
                .onChanged { value in
                    let start = dragStartRatio ?? inspectorStore.primaryRatio
                    if dragStartRatio == nil {
                        dragStartRatio = start
                    }
                    if !isDraggingDivider {
                        isDraggingDivider = true
                    }
                    let next = WorkspaceSplitLayoutCalculator.updatedRatio(
                        startingRatio: start,
                        dragTranslationX: Double(value.translation.width),
                        totalWidth: totalWidth,
                        dividerWidth: dividerLayoutWidth
                    )
                    inspectorStore.setPrimaryRatio(next, persist: false)
                }
                .onEnded { value in
                    let start = dragStartRatio ?? inspectorStore.primaryRatio
                    let finalRatio = WorkspaceSplitLayoutCalculator.updatedRatio(
                        startingRatio: start,
                        dragTranslationX: Double(value.translation.width),
                        totalWidth: totalWidth,
                        dividerWidth: dividerLayoutWidth
                    )
                    dragStartRatio = nil
                    isDraggingDivider = false
                    inspectorStore.setPrimaryRatio(finalRatio, persist: true)
                    HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                }
        )
        .simultaneousGesture(
            TapGesture(count: 2)
                .onEnded {
                    dragStartRatio = nil
                    isDraggingDivider = false
                    HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                    if reduceMotion {
                        inspectorStore.resetPrimaryRatio(persist: true)
                    } else {
                        withAnimation(.easeOut(duration: 0.18)) {
                            inspectorStore.resetPrimaryRatio(persist: true)
                        }
                    }
                }
        )
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Inspector width")
        .accessibilityValue("\(Int(inspectorWidth.rounded())) points")
        .accessibilityHint("Swipe up or down to resize the inspector, or double-tap to reset to default width")
        .accessibilityAdjustableAction { direction in
            dragStartRatio = nil
            switch direction {
            case .increment:
                inspectorStore.adjustInspectorWidth(
                    .widenInspector,
                    totalWidth: totalWidth,
                    dividerWidth: dividerLayoutWidth,
                    persist: true
                )
            case .decrement:
                inspectorStore.adjustInspectorWidth(
                    .narrowInspector,
                    totalWidth: totalWidth,
                    dividerWidth: dividerLayoutWidth,
                    persist: true
                )
            @unknown default:
                break
            }
            HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
        }
        .accessibilityAction(named: "Reset inspector width") {
            dragStartRatio = nil
            inspectorStore.resetPrimaryRatio(persist: true)
            HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
        }
        .accessibilityIdentifier("workspaceSplit.divider")
    }

    // MARK: - Legacy Resizable Divider (PA-401 Compact / Narrow iPad)

    private func legacySplitDividerHandle(totalWidth: Double) -> some View {
        ZStack {
            Rectangle()
                .fill(PocketTheme.elevated)
            Rectangle()
                .fill(PocketTheme.border)
                .frame(width: 1)
            Capsule()
                .fill(PocketTheme.borderStrong)
                .frame(width: 4, height: 36)
        }
        .contentShape(Rectangle())
        .gesture(
            DragGesture(minimumDistance: 2)
                .onChanged { value in
                    let start = dragStartRatio ?? inspectorStore.primaryRatio
                    if dragStartRatio == nil {
                        dragStartRatio = start
                    }
                    let next = WorkspaceSplitLayoutCalculator.updatedRatio(
                        startingRatio: start,
                        dragTranslationX: Double(value.translation.width),
                        totalWidth: totalWidth
                    )
                    inspectorStore.setPrimaryRatio(next, persist: false)
                }
                .onEnded { value in
                    let start = dragStartRatio ?? inspectorStore.primaryRatio
                    let finalRatio = WorkspaceSplitLayoutCalculator.updatedRatio(
                        startingRatio: start,
                        dragTranslationX: Double(value.translation.width),
                        totalWidth: totalWidth
                    )
                    dragStartRatio = nil
                    inspectorStore.setPrimaryRatio(finalRatio, persist: true)
                    HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                }
        )
        .accessibilityLabel("Resize inspector pane")
        .accessibilityIdentifier("workspaceSplit.divider")
    }

    // MARK: - Inspector Pane Chrome & Content

    private func inspectorPane(isSheet: Bool) -> some View {
        VStack(spacing: 0) {
            if isWideStyle {
                wideIPadInspectorHeader(isSheet: isSheet)
            } else {
                legacyInspectorHeaderBar(isSheet: isSheet)
            }

            Group {
                switch effectiveTab {
                case .info:
                    if let infoTabContent {
                        infoTabContent(isSheet)
                            .background(
                                InspectorScrollOffsetTracker(
                                    tab: .info,
                                    scopeID: context.scrollScopeID,
                                    isLocked: appLock.isLocked,
                                    inspectorStore: inspectorStore
                                )
                            )
                    } else {
                        embeddedDiffTab
                    }
                case .diff:
                    embeddedDiffTab
                        .background(
                            InspectorScrollOffsetTracker(
                                tab: .diff,
                                scopeID: context.scrollScopeID,
                                isLocked: appLock.isLocked,
                                inspectorStore: inspectorStore
                            )
                        )
                case .code:
                    embeddedCodeReaderTab
                        .background(
                            InspectorScrollOffsetTracker(
                                tab: .code,
                                scopeID: context.scrollScopeID,
                                isLocked: appLock.isLocked,
                                inspectorStore: inspectorStore
                            )
                        )
                case .terminal:
                    embeddedPairedTerminalTab(isSheet: isSheet)
                case .artifacts:
                    embeddedArtifactsTab
                        .background(
                            InspectorScrollOffsetTracker(
                                tab: .artifacts,
                                scopeID: context.scrollScopeID,
                                isLocked: appLock.isLocked,
                                inspectorStore: inspectorStore
                            )
                        )
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .background(isWideStyle ? Color(.systemBackground) : PocketTheme.elevated)
    }

    // MARK: - Wide iPad Inspector Header (Matches `landscape_inspector.png`)

    private func wideIPadInspectorHeader(isSheet: Bool) -> some View {
        let trackFill: Color = {
            if isIncreaseContrast {
                return isDark ? Color(.tertiarySystemBackground) : Color(.secondarySystemBackground)
            }
            return isDark
                ? Color(.secondarySystemFill).opacity(reduceTransparency ? 0.9 : 0.72)
                : Color(.secondarySystemFill).opacity(reduceTransparency ? 0.85 : 0.65)
        }()

        return VStack(spacing: 0) {
            HStack(spacing: 8) {
                if isSheet {
                    Text("Inspector")
                        .font(.headline)
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                }

                if let cwd = context.cwd, !cwd.isEmpty {
                    Button {
                        guard AppLockPolicy.allowsWorktreeManagerPresentation(isLocked: appLock.isLocked) else { return }
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        performOrQueueInspectorAction(
                            .openWorktreeManager(hostID: context.hostID, cwd: cwd),
                            fromSheet: isSheet
                        )
                    } label: {
                        Label("Worktrees", systemImage: "arrow.triangle.branch")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 10)
                            .frame(minHeight: IPadWideLayoutPolicy.minTapTargetSize)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .pocketPointerEffect(.highlight, in: Capsule())
                    .disabled(!AppLockPolicy.allowsWorktreeManagerPresentation(isLocked: appLock.isLocked))
                    .accessibilityLabel("Manage Git Worktrees")
                    .accessibilityIdentifier("workspaceSplit.worktreesButton")
                }

                Spacer(minLength: 4)

                if isSheet {
                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        inspectorStore.closeInspector()
                    } label: {
                        Text("Done")
                            .font(.body.weight(.semibold))
                            .foregroundStyle(Color.accentColor)
                            .frame(
                                minWidth: IPadWideLayoutPolicy.minTapTargetSize,
                                minHeight: IPadWideLayoutPolicy.minTapTargetSize
                            )
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Close Inspector")
                    .accessibilityIdentifier("workspaceSplit.closeButton")
                } else {
                    Button {
                        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                        inspectorStore.closeInspector()
                    } label: {
                        Image(systemName: "sidebar.right")
                            .font(.body.weight(.medium))
                            .foregroundStyle(Color.accentColor)
                            .frame(
                                width: IPadWideLayoutPolicy.minTapTargetSize,
                                height: IPadWideLayoutPolicy.minTapTargetSize
                            )
                            .contentShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .pocketGlassSurface(in: Circle(), interactive: true, isDarkSurface: isDark)
                    .pocketPointerEffect(.lift, in: Circle())
                    .accessibilityLabel("Hide Inspector")
                    .accessibilityIdentifier("workspaceSplit.closeButton")
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 4)
            .frame(minHeight: IPadWideLayoutPolicy.toolbarHeight)

            // 5-tab Mac-parity pill segmented strip (Info, Changes, Files, Artifacts, Terminal)
            ScrollViewReader { proxy in
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 2) {
                        ForEach(availableTabs) { tab in
                            let isSelected = tab == effectiveTab
                            let pillFill: Color = isSelected
                                ? (isDark ? Color(.tertiarySystemBackground) : Color(.systemBackground))
                                : Color.clear
                            Button {
                                HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                                inspectorStore.selectTab(tab)
                            } label: {
                                Text(tab.macTitle)
                                    .font(.subheadline)
                                    .fontWeight(isSelected ? .semibold : .regular)
                                    .foregroundStyle(isSelected ? .primary : .secondary)
                                    .lineLimit(1)
                                    .padding(.horizontal, 14)
                                    .frame(minHeight: 38)
                                    .background {
                                        Capsule(style: .continuous)
                                            .fill(pillFill)
                                            .shadow(
                                                color: (isSelected && !isDark) ? Color.black.opacity(0.06) : .clear,
                                                radius: 2,
                                                x: 0,
                                                y: 1
                                            )
                                    }
                                    .overlay(
                                        Capsule(style: .continuous)
                                            .strokeBorder(
                                                isSelected && isIncreaseContrast ? Color(.separator) : Color.clear,
                                                lineWidth: 1
                                            )
                                    )
                                    .frame(minHeight: IPadWideLayoutPolicy.minTapTargetSize)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .pocketPointerEffect(.highlight, in: Capsule(style: .continuous))
                            .id(tab)
                            .accessibilityLabel(tab.macTitle)
                            .accessibilityAddTraits(isSelected ? .isSelected : [])
                            .accessibilityIdentifier("workspaceSplit.tab.\(tab.rawValue)")
                        }
                    }
                    .padding(3)
                }
                .background(trackFill, in: Capsule(style: .continuous))
                .overlay(
                    Capsule(style: .continuous)
                        .strokeBorder(
                            isIncreaseContrast ? Color(.separator).opacity(0.9) : Color.clear,
                            lineWidth: 1
                        )
                )
                .onChange(of: effectiveTab) { _, nextTab in
                    if reduceMotion {
                        proxy.scrollTo(nextTab, anchor: .center)
                    } else {
                        withAnimation(.easeOut(duration: 0.15)) {
                            proxy.scrollTo(nextTab, anchor: .center)
                        }
                    }
                }
            }
            .padding(.horizontal, 14)
            .padding(.bottom, 10)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("workspaceSplit.tabPicker")
        }
        .background(Color(.systemBackground))
    }

    // MARK: - Compact / iPhone Inspector Header (PA-401, PA-449 Info Tab Parity)

    private func legacyInspectorHeaderBar(isSheet: Bool) -> some View {
        let trackFill: Color = isIncreaseContrast
            ? Color(.secondarySystemBackground)
            : Color(.secondarySystemFill).opacity(reduceTransparency ? 0.85 : 0.65)

        return VStack(spacing: 6) {
            HStack(spacing: 8) {
                Text("Inspector")
                    .font(.headline)
                    .foregroundStyle(PocketTheme.text)
                    .lineLimit(1)

                Spacer(minLength: 4)

                if let cwd = context.cwd, !cwd.isEmpty {
                    Button {
                        guard AppLockPolicy.allowsWorktreeManagerPresentation(isLocked: appLock.isLocked) else { return }
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        performOrQueueInspectorAction(
                            .openWorktreeManager(hostID: context.hostID, cwd: cwd),
                            fromSheet: isSheet
                        )
                    } label: {
                        Label("Worktrees", systemImage: "arrow.triangle.branch")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PocketTheme.accent)
                            .padding(.horizontal, 10)
                            .frame(minHeight: IPadWideLayoutPolicy.minTapTargetSize)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(!AppLockPolicy.allowsWorktreeManagerPresentation(isLocked: appLock.isLocked))
                    .accessibilityLabel("Manage Git Worktrees")
                    .accessibilityIdentifier("workspaceSplit.worktreesButton")
                }

                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    inspectorStore.closeInspector()
                } label: {
                    if isSheet {
                        Text("Done")
                            .font(.body.weight(.semibold))
                            .foregroundStyle(PocketTheme.accent)
                            .frame(
                                minWidth: IPadWideLayoutPolicy.minTapTargetSize,
                                minHeight: IPadWideLayoutPolicy.minTapTargetSize
                            )
                            .contentShape(Rectangle())
                    } else {
                        Image(systemName: "xmark")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PocketTheme.textDim)
                            .frame(
                                width: IPadWideLayoutPolicy.minTapTargetSize,
                                height: IPadWideLayoutPolicy.minTapTargetSize
                            )
                            .contentShape(Rectangle())
                    }
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Close Inspector")
                .accessibilityIdentifier("workspaceSplit.closeButton")
            }

            ScrollViewReader { proxy in
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 2) {
                        ForEach(availableTabs) { tab in
                            let isSelected = tab == effectiveTab
                            Button {
                                HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                                inspectorStore.selectTab(tab)
                            } label: {
                                Text(tab.macTitle)
                                    .font(.subheadline)
                                    .fontWeight(isSelected ? .semibold : .regular)
                                    .foregroundStyle(isSelected ? PocketTheme.text : PocketTheme.textDim)
                                    .lineLimit(1)
                                    .padding(.horizontal, 12)
                                    .frame(minHeight: 38)
                                    .background {
                                        Capsule(style: .continuous)
                                            .fill(isSelected ? Color(.systemBackground) : Color.clear)
                                            .shadow(
                                                color: isSelected ? Color.black.opacity(0.06) : .clear,
                                                radius: 2,
                                                x: 0,
                                                y: 1
                                            )
                                    }
                                    .overlay(
                                        Capsule(style: .continuous)
                                            .strokeBorder(
                                                isSelected && isIncreaseContrast ? Color(.separator) : Color.clear,
                                                lineWidth: 1
                                            )
                                    )
                                    .frame(minHeight: IPadWideLayoutPolicy.minTapTargetSize)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .id(tab)
                            .accessibilityLabel(tab.macTitle)
                            .accessibilityAddTraits(isSelected ? .isSelected : [])
                            .accessibilityIdentifier("workspaceSplit.tab.\(tab.rawValue)")
                        }
                    }
                    .padding(3)
                }
                .background(trackFill, in: Capsule(style: .continuous))
                .onChange(of: effectiveTab) { _, nextTab in
                    if reduceMotion {
                        proxy.scrollTo(nextTab, anchor: .center)
                    } else {
                        withAnimation(.easeOut(duration: 0.15)) {
                            proxy.scrollTo(nextTab, anchor: .center)
                        }
                    }
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("workspaceSplit.tabPicker")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(PocketTheme.background)
        .overlay(alignment: .bottom) {
            Rectangle().fill(PocketTheme.border).frame(height: 0.75)
        }
    }

    @ViewBuilder
    private var embeddedDiffTab: some View {
        if let diffReq = context.diffRequest, diffReq.kind == .session {
            NativeDiffViewerView(
                diffStore: diffStore,
                appLock: appLock,
                profile: profile,
                request: diffReq,
                onAskAgent: { payload in
                    let outcome = onAskAgent(payload)
                    if presentationMode == .sheet,
                       outcome == .deliveredToNativeComposer || outcome == .dispatchedToWebView {
                        inspectorStore.closeInspector()
                    }
                    return outcome
                },
                onOpenFileBrowser: { req in
                    if let path = req.initialPath, !path.isEmpty {
                        inspectorStore.openCodeFile(path, isLocked: appLock.isLocked)
                    } else {
                        inspectorStore.selectTab(.code)
                    }
                },
                isEmbeddedInInspector: true,
                lockedTab: .diff,
                externalRefreshToken: inspectorStore.diffAutoRefreshToken,
                externalSelectedFilePath: inspectorStore.pendingDiffFilePath,
                externalSelectionToken: inspectorStore.pendingDiffFileSelectionToken,
                onDismiss: {
                    inspectorStore.closeInspector()
                }
            )
            .id("inspector-diff-\(diffReq.id)")
        } else {
            emptyInspectorPlaceholder(
                icon: "doc.text.magnifyingglass",
                title: "Git Diff Unavailable",
                detail: "Open a coding agent session in a git repository to inspect live working-tree diffs."
            )
        }
    }

    @ViewBuilder
    private var embeddedCodeReaderTab: some View {
        if let fileReq = context.fileBrowserRequest {
            NativeFileBrowserView(
                browserStore: fileBrowserStore,
                appLock: appLock,
                profile: profile,
                request: fileReq,
                onAskAgent: { payload in
                    let outcome = onAskAgent(payload)
                    if presentationMode == .sheet,
                       outcome == .deliveredToNativeComposer || outcome == .dispatchedToWebView {
                        inspectorStore.closeInspector()
                    }
                    return outcome
                },
                isEmbeddedInInspector: true,
                externalSelectedFilePath: inspectorStore.pendingCodeFilePath,
                externalSelectionToken: inspectorStore.pendingCodeFileSelectionToken,
                onDismiss: {
                    inspectorStore.closeInspector()
                }
            )
            .id("inspector-files-\(fileReq.id)")
        } else {
            emptyInspectorPlaceholder(
                icon: "folder",
                title: "Workspace Files Unavailable",
                detail: "This conversation does not have an attached project directory."
            )
        }
    }

    @ViewBuilder
    private func embeddedPairedTerminalTab(isSheet: Bool) -> some View {
        if let binding = inspectorStore.pairedTerminal, !appLock.isLocked {
            VStack(spacing: 0) {
                HStack(spacing: 8) {
                    Image(systemName: "terminal.fill")
                        .font(.caption2)
                        .foregroundStyle(Color(red: 0x58 / 255.0, green: 0xA6 / 255.0, blue: 0xFF / 255.0))
                    Text(binding.title)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NativeTerminalTheme.foreground)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    if matchingWorkspaceShells.count > 1 {
                        Menu("Switch") {
                            ForEach(matchingWorkspaceShells) { shell in
                                Button(shell.title) {
                                    bindShell(shell)
                                }
                            }
                        }
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(Color(red: 0x79 / 255.0, green: 0xC0 / 255.0, blue: 0xFF / 255.0))
                    }
                    Button("Detach") {
                        pairedTerminalStore.disconnectAndWipe()
                        inspectorStore.clearPairedTerminal()
                    }
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(NativeTerminalTheme.textDim)
                    .buttonStyle(.plain)
                    .frame(minWidth: 44, minHeight: 32)
                    .accessibilityIdentifier("workspaceSplit.detachTerminalButton")
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(NativeTerminalTheme.surfaceElevated)

                NativeTerminalView(
                    terminalStore: pairedTerminalStore,
                    macroStore: macroStore,
                    appLock: appLock,
                    profile: profile,
                    sessionID: binding.sessionID,
                    hostID: binding.hostID,
                    initialTitle: binding.title,
                    agentDisplayName: "Shell",
                    cwd: binding.cwd,
                    isLive: true,
                    adopted: binding.adopted,
                    skipPermissionsEnabled: binding.skipPermissionsEnabled,
                    onBack: nil,
                    onOpenWebFallback: { route in
                        performOrQueueInspectorAction(
                            .openRouteInWindow(hashRoute: route),
                            fromSheet: isSheet
                        )
                    },
                    onOpenDiffViewer: { _ in
                        inspectorStore.selectTab(.diff)
                    },
                    onOpenFileBrowser: { _ in
                        inspectorStore.selectTab(.code)
                    },
                    onOpenMacroEditor: {
                        performOrQueueInspectorAction(.openMacroEditor, fromSheet: isSheet)
                    },
                    onShowToast: onShowToast,
                    onSessionStopped: {
                        pairedTerminalStore.disconnectAndWipe()
                        inspectorStore.clearPairedTerminal()
                        Task {
                            await homeStore.refresh(for: profile)
                        }
                    },
                    isEmbeddedInInspector: true,
                    shouldKeepConnectionOnDisappear: {
                        inspectorStore.isInspectorOpen
                            && inspectorStore.pairedTerminal?.sessionID == binding.sessionID
                            && !appLock.isLocked
                    }
                )
                .id("inspector-pty-\(binding.sessionID)")
            }
            .accessibilityIdentifier("workspaceSplit.pairedTerminal")
        } else {
            pairedTerminalLauncherView
        }
    }

    private var pairedTerminalLauncherView: some View {
        let primaryText: Color = isWideStyle ? .primary : PocketTheme.text
        let secondaryText: Color = isWideStyle ? .secondary : PocketTheme.textDim
        let surfaceBg: Color = isWideStyle ? Color(.systemBackground) : PocketTheme.elevated
        let cardBg: Color = isWideStyle ? Color(.secondarySystemBackground) : PocketTheme.background

        return VStack(spacing: 14) {
            Image(systemName: "terminal")
                .font(.system(size: 32, weight: .semibold))
                .foregroundStyle(Color.accentColor)

            VStack(spacing: 4) {
                Text("Paired PTY Terminal")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(primaryText)
                if let cwd = context.cwd, !cwd.isEmpty {
                    Text(cwd)
                        .font(.caption2.monospaced())
                        .foregroundStyle(secondaryText)
                        .lineLimit(2)
                        .truncationMode(.middle)
                        .multilineTextAlignment(.center)
                } else {
                    Text("No workspace directory attached to this session.")
                        .font(.caption)
                        .foregroundStyle(secondaryText)
                }
            }

            if let err = inspectorStore.pairedTerminalError {
                Text(err)
                    .font(.caption)
                    .foregroundStyle(Color(.systemRed))
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 16)
            }

            if !matchingWorkspaceShells.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Attach Running Shell")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(secondaryText)
                    ForEach(matchingWorkspaceShells.prefix(4)) { shell in
                        Button {
                            HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                            bindShell(shell)
                        } label: {
                            HStack(spacing: 8) {
                                Circle()
                                    .fill(Color(.systemGreen))
                                    .frame(width: 7, height: 7)
                                Text(shell.title)
                                    .font(.callout.weight(.medium))
                                    .foregroundStyle(primaryText)
                                    .lineLimit(1)
                                Spacer()
                                Image(systemName: "arrow.right.circle.fill")
                                    .foregroundStyle(Color.accentColor)
                            }
                            .padding(.horizontal, 12)
                            .frame(minHeight: IPadWideLayoutPolicy.minTapTargetSize)
                            .background(cardBg, in: RoundedRectangle(cornerRadius: 10))
                        }
                        .buttonStyle(.plain)
                        .pocketPointerEffect(.highlight, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                }
                .padding(.horizontal, 16)
            }

            if let cwd = context.cwd, !cwd.isEmpty {
                Button {
                    HapticsManager.shared.trigger(.medium, isLocked: appLock.isLocked)
                    Task {
                        await inspectorStore.launchPairedShell(
                            profile: profile,
                            hostID: context.hostID,
                            cwd: cwd,
                            launcher: launcherService
                        )
                        await homeStore.refresh(for: profile)
                    }
                } label: {
                    if inspectorStore.isStartingPairedTerminal {
                        ProgressView()
                            .controlSize(.small)
                            .frame(minHeight: IPadWideLayoutPolicy.minTapTargetSize)
                    } else {
                        Label("Start Shell in Workspace", systemImage: "plus.circle.fill")
                            .font(.subheadline.weight(.semibold))
                            .frame(minHeight: IPadWideLayoutPolicy.minTapTargetSize)
                    }
                }
                .buttonStyle(.borderedProminent)
                .tint(Color.accentColor)
                .pocketPointerEffect(.lift, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .disabled(inspectorStore.isStartingPairedTerminal || appLock.isLocked)
                .accessibilityIdentifier("workspaceSplit.startPairedShellButton")
            }
        }
        .padding(20)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(surfaceBg)
        .accessibilityIdentifier("workspaceSplit.pairedTerminalLauncher")
    }

    @ViewBuilder
    private var embeddedArtifactsTab: some View {
        if let diffReq = context.diffRequest {
            let artifactsReq = DiffViewerOpenRequest(
                sessionId: diffReq.sessionId,
                hostId: diffReq.hostId,
                initialPath: diffReq.initialPath,
                kind: diffReq.kind,
                initialTab: .artifacts,
                transport: diffReq.transport
            )
            NativeDiffViewerView(
                diffStore: diffStore,
                appLock: appLock,
                profile: profile,
                request: artifactsReq,
                onAskAgent: { payload in
                    let outcome = onAskAgent(payload)
                    if presentationMode == .sheet,
                       outcome == .deliveredToNativeComposer || outcome == .dispatchedToWebView {
                        inspectorStore.closeInspector()
                    }
                    return outcome
                },
                isEmbeddedInInspector: true,
                lockedTab: .artifacts,
                externalRefreshToken: inspectorStore.diffAutoRefreshToken,
                onDismiss: {
                    inspectorStore.closeInspector()
                }
            )
            .id("inspector-artifacts-\(artifactsReq.id)")
        } else {
            emptyInspectorPlaceholder(
                icon: "doc.richtext",
                title: "No Session Artifacts",
                detail: "Artifacts generated during this session will appear here for Quick Look preview."
            )
        }
    }

    private func emptyInspectorPlaceholder(icon: String, title: String, detail: String) -> some View {
        VStack(spacing: 10) {
            Image(systemName: icon)
                .font(.system(size: 28, weight: .semibold))
                .foregroundStyle(isWideStyle ? .secondary : PocketTheme.textDim)
            Text(title)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(isWideStyle ? .primary : PocketTheme.text)
            Text(detail)
                .font(.callout)
                .foregroundStyle(isWideStyle ? .secondary : PocketTheme.textDim)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 24)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(isWideStyle ? Color(.systemBackground) : PocketTheme.elevated)
    }

    // MARK: - Helpers

    private func updateLayoutMetrics(size: CGSize) {
        containerSize = size
        let deviceClass: WorkspaceDeviceClass
        if isWideStyle {
            deviceClass = isWideIPadLandscape ? .ipadLandscape : .ipadPortrait
        } else {
            deviceClass = WorkspaceDeviceClass.resolve(
                isPad: isPad,
                isMac: false,
                containerWidth: Double(size.width),
                containerHeight: Double(size.height)
            )
        }
        inspectorStore.updateDeviceClass(deviceClass)
    }

    private func reportDockedMetrics(isDocked: Bool, inset: CGFloat) {
        onDockedPresentationChanged?(isDocked)
        onDockedInspectorInsetChanged?(isDocked ? inset : 0)
    }

    private func syncSheetPresentation(shouldShow: Bool) {
        if shouldShow {
            isProgrammaticSheetDismiss = false
            if !isSheetPresented {
                isSheetPresented = true
            }
        } else {
            if isSheetPresented {
                isProgrammaticSheetDismiss = true
                isSheetPresented = false
            }
        }
    }

    private func performOrQueueInspectorAction(
        _ action: WorkspaceInspectorDeferredAction,
        fromSheet: Bool
    ) {
        guard !appLock.isLocked,
              AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked: appLock.isLocked) else {
            inspectorStore.clearPendingAction()
            return
        }
        if fromSheet {
            _ = inspectorStore.requestDeferredActionFromSheet(
                action,
                profileID: profile.id,
                isLocked: appLock.isLocked,
                isAuthenticated: true
            )
        } else {
            executeInspectorAction(action)
        }
    }

    private func consumeAndRunDeferredActionIfNeeded() {
        guard let ticket = inspectorStore.takePendingActionOnSheetDismiss(
            isLocked: appLock.isLocked,
            isAuthenticated: true,
            activeProfileID: profile.id
        ) else {
            return
        }
        let expectedProfileID = profile.id
        Task { @MainActor in
            await Task.yield()
            guard !Task.isCancelled,
                  profile.id == expectedProfileID,
                  inspectorStore.shouldExecuteDeferredAction(
                      ticket,
                      isLocked: appLock.isLocked,
                      isAuthenticated: true,
                      activeProfileID: expectedProfileID
                  ) else {
                return
            }
            executeInspectorAction(ticket.action)
        }
    }

    private func executeInspectorAction(_ action: WorkspaceInspectorDeferredAction) {
        guard !appLock.isLocked else { return }
        if let onPerformDeferredInspectorAction {
            onPerformDeferredInspectorAction(action)
            return
        }
        switch action {
        case .openWorktreeManager(let hostID, let cwd):
            guard AppLockPolicy.allowsWorktreeManagerPresentation(isLocked: appLock.isLocked) else { return }
            onOpenWorktreeManager(hostID, cwd)
        case .openRouteInWindow(let hashRoute):
            let reason = FastPathRouteBuilder.classifyWebHandoffReason(for: hashRoute)
            onOpenWebRoute(hashRoute, reason)
        case .openMacroEditor:
            onOpenMacroEditor()
        case .openFullDiffViewer, .openFullFileBrowser, .selectTarget, .openDocWorkspace, .openVoiceMode, .openBrowser:
            break
        }
    }

    private func autoBindExistingShellIfNeeded() {
        guard inspectorStore.pairedTerminal == nil,
              let firstShell = matchingWorkspaceShells.first else {
            return
        }
        bindShell(firstShell)
    }

    private func bindShell(_ shell: FleetSessionItem) {
        inspectorStore.bindPairedTerminal(WorkspacePairedTerminalBinding(
            sessionID: shell.sessionID,
            hostID: shell.hostID,
            cwd: shell.cwd,
            title: shell.title,
            adopted: shell.adopted,
            skipPermissionsEnabled: shell.skipPermissionsEnabled
        ))
    }
}

// MARK: - Inspector Per-Tab Scroll Offset Tracker (Strictly Memory-Only, PA-445)

/// Attaches to the primary `UIScrollView` inside an inspector tab so rotating between
/// docked (landscape) and sheet (portrait) restores the exact vertical scroll offset
/// without persisting anything to disk.
private struct InspectorScrollOffsetTracker: UIViewRepresentable {
    let tab: WorkspaceInspectorTab
    let scopeID: String
    let isLocked: Bool
    let inspectorStore: WorkspaceInspectorStore

    func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    func makeUIView(context: Context) -> ProbeUIView {
        let view = ProbeUIView()
        view.isUserInteractionEnabled = false
        view.backgroundColor = .clear
        let coordinator = context.coordinator
        view.onAttached = { [weak coordinator, weak view] in
            guard let view else { return }
            coordinator?.attachIfNeeded(from: view)
        }
        return view
    }

    func updateUIView(_ uiView: ProbeUIView, context: Context) {
        context.coordinator.parent = self
        context.coordinator.attachIfNeeded(from: uiView)
    }

    static func dismantleUIView(_ uiView: ProbeUIView, coordinator: Coordinator) {
        uiView.onAttached = nil
        coordinator.detach()
    }

    @MainActor
    final class ProbeUIView: UIView {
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
    final class Coordinator {
        var parent: InspectorScrollOffsetTracker
        private weak var scrollView: UIScrollView?
        private var offsetObservation: NSKeyValueObservation?
        private var hasRestored = false
        private var restoreAttempts = 0
        private var isApplyingProgrammatic = false
        private var trackedKey: String

        init(parent: InspectorScrollOffsetTracker) {
            self.parent = parent
            self.trackedKey = "\(parent.tab.rawValue):\(parent.scopeID)"
        }

        func attachIfNeeded(from view: UIView) {
            let nextKey = "\(parent.tab.rawValue):\(parent.scopeID)"
            if trackedKey != nextKey {
                trackedKey = nextKey
                hasRestored = false
                restoreAttempts = 0
            }
            guard !parent.isLocked else {
                detach()
                return
            }
            guard let found = findTargetScrollView(from: view) else { return }
            if scrollView === found {
                restoreIfNeeded()
                return
            }
            detach()
            scrollView = found
            hasRestored = false
            restoreAttempts = 0
            offsetObservation = found.observe(\.contentOffset, options: [.new]) { [weak self] _, _ in
                Task { @MainActor [weak self] in
                    self?.handleOffsetChanged()
                }
            }
            restoreIfNeeded()
        }

        func detach() {
            offsetObservation?.invalidate()
            offsetObservation = nil
            scrollView = nil
        }

        private func findTargetScrollView(from view: UIView) -> UIScrollView? {
            if let superview = view.superview, let descendant = firstVerticalScrollView(in: superview) {
                return descendant
            }
            var cursor = view.superview
            while let current = cursor {
                if let sv = current as? UIScrollView {
                    return sv
                }
                cursor = current.superview
            }
            return nil
        }

        private func firstVerticalScrollView(in root: UIView) -> UIScrollView? {
            if let sv = root as? UIScrollView {
                return sv
            }
            for child in root.subviews {
                if let found = firstVerticalScrollView(in: child) {
                    return found
                }
            }
            return nil
        }

        private func restoreIfNeeded() {
            guard !hasRestored, !parent.isLocked, let scrollView else { return }
            guard let savedOffset = parent.inspectorStore.scrollOffset(
                for: parent.tab,
                scopeID: parent.scopeID
            ), savedOffset > 0 else {
                hasRestored = true
                return
            }
            let insets = scrollView.adjustedContentInset
            let viewportHeight = Double(scrollView.bounds.height - insets.top - insets.bottom)
            let maxOffset = max(0, Double(scrollView.contentSize.height) - viewportHeight)
            if maxOffset < 4 && restoreAttempts < 10 {
                restoreAttempts += 1
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.04) { [weak self] in
                    self?.restoreIfNeeded()
                }
                return
            }
            hasRestored = true
            guard maxOffset > 0 else { return }
            let clamped = min(savedOffset, maxOffset)
            isApplyingProgrammatic = true
            scrollView.setContentOffset(
                CGPoint(x: scrollView.contentOffset.x, y: CGFloat(clamped) - insets.top),
                animated: false
            )
            DispatchQueue.main.async { [weak self] in
                self?.isApplyingProgrammatic = false
            }
        }

        private func handleOffsetChanged() {
            guard !isApplyingProgrammatic, !parent.isLocked, hasRestored, let scrollView else {
                return
            }
            let insets = scrollView.adjustedContentInset
            let offsetFromTop = max(0, Double(scrollView.contentOffset.y + insets.top))
            parent.inspectorStore.saveScrollOffset(
                offsetFromTop,
                for: parent.tab,
                scopeID: parent.scopeID
            )
        }
    }
}

// MARK: - iPadOS Trackpad / Mouse Column-Resize Pointer on Divider (PA-446)

/// Attaches a `UIPointerInteraction` to the wide iPad split divider so hovering with
/// a trackpad or mouse displays the native horizontal column-resize pointer (`<|>`),
/// matching macOS's `NSCursor.resizeLeftRight` while staying disabled under App Lock.
private struct IPadResizePointerOverlay: UIViewRepresentable {
    let isEnabled: Bool

    func makeCoordinator() -> Coordinator {
        Coordinator(isEnabled: isEnabled)
    }

    func makeUIView(context: Context) -> UIView {
        let view = UIView(frame: .zero)
        view.backgroundColor = .clear
        view.isUserInteractionEnabled = isEnabled
        let interaction = UIPointerInteraction(delegate: context.coordinator)
        view.addInteraction(interaction)
        return view
    }

    func updateUIView(_ uiView: UIView, context: Context) {
        context.coordinator.isEnabled = isEnabled
        uiView.isUserInteractionEnabled = isEnabled
    }

    @MainActor
    final class Coordinator: NSObject, UIPointerInteractionDelegate {
        var isEnabled: Bool

        init(isEnabled: Bool) {
            self.isEnabled = isEnabled
        }

        func pointerInteraction(
            _ interaction: UIPointerInteraction,
            styleFor region: UIPointerRegion
        ) -> UIPointerStyle? {
            guard isEnabled else { return nil }
            let style = UIPointerStyle(
                shape: .verticalBeam(length: 24),
                constrainedAxes: .vertical
            )
            style.accessories = [.arrow(.left), .arrow(.right)]
            return style
        }
    }
}
#endif
