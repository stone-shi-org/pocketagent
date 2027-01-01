import Combine
import Foundation

// MARK: - Docked Side-by-Side Inspector Split Pane (PA-401, Foundation-only)

/// Tabs hosted inside the docked right-hand inspector pane (or compact sheet)
/// alongside `NativeChatView` and `NativeTerminalView`.
public enum WorkspaceInspectorTab: String, Codable, Equatable, Hashable, Sendable, CaseIterable, Identifiable {
    case info
    case diff
    case code
    case artifacts
    case terminal

    public var id: String { rawValue }

    /// Ordered tabs shown in the macOS workspace inspector (PA-434).
    public static let macTabs: [WorkspaceInspectorTab] = [.info, .diff, .code, .artifacts, .terminal]

    public var title: String {
        switch self {
        case .info: return "Info"
        case .diff: return "Diff"
        case .code: return "Files"
        case .artifacts: return "Artifacts"
        case .terminal: return "Terminal"
        }
    }

    /// Quiet, HIG-aligned tab label used in the macOS inspector segmented control.
    public var macTitle: String {
        switch self {
        case .info: return "Info"
        case .diff: return "Changes"
        case .code: return "Files"
        case .artifacts: return "Artifacts"
        case .terminal: return "Terminal"
        }
    }

    public var systemImage: String {
        switch self {
        case .info: return "info.circle"
        case .diff: return "doc.text.magnifyingglass"
        case .code: return "folder"
        case .artifacts: return "doc.richtext"
        case .terminal: return "terminal"
        }
    }
}

/// Device form-factor bucket used strictly for non-secret UI layout preferences
/// (last inspector tab and split ratio).
public enum WorkspaceDeviceClass: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case iphone
    case ipadPortrait
    case ipadLandscape
    case mac

    public static func resolve(
        isPad: Bool,
        isMac: Bool,
        containerWidth: Double,
        containerHeight: Double
    ) -> WorkspaceDeviceClass {
        if isMac {
            return .mac
        }
        guard isPad else {
            return .iphone
        }
        if containerWidth > containerHeight {
            return .ipadLandscape
        }
        return .ipadPortrait
    }
}

/// Adaptive presentation mode for the inspector pane.
public enum WorkspaceSplitPresentationMode: String, Equatable, Hashable, Sendable {
    /// Resizable side-by-side split pane (regular-width iPad landscape/portrait wide & macOS).
    case dockedSideBySide
    /// Clean modal sheet presentation (compact iPhone & narrow iPad Split View / Slide Over).
    case sheet
}

/// Resolved pixel widths for the primary pane, draggable divider, and docked inspector pane.
public struct WorkspaceSplitPaneWidths: Equatable, Sendable {
    public let primaryWidth: Double
    public let dividerWidth: Double
    public let inspectorWidth: Double

    public init(primaryWidth: Double, dividerWidth: Double, inspectorWidth: Double) {
        self.primaryWidth = primaryWidth
        self.dividerWidth = dividerWidth
        self.inspectorWidth = inspectorWidth
    }

    public var totalWidth: Double {
        primaryWidth + dividerWidth + inspectorWidth
    }
}

/// Pure, Foundation-only layout & clamping rules for `NativeWorkspaceSplitView` (PA-401).
public enum WorkspaceSplitLayoutCalculator {
    public static let defaultPrimaryRatio: Double = 0.54
    /// Default chat/primary ratio on landscape iPad when sidebar, chat, and inspector
    /// are all docked together (matches `landscape_inspector.png`: ~62% chat, ~38% inspector
    /// within the detail area, ~330 pt inspector on an 11-inch iPad).
    public static let ipadLandscapeDefaultPrimaryRatio: Double = 0.62
    public static let minPrimaryRatio: Double = 0.35
    public static let maxPrimaryRatio: Double = 0.72
    public static let defaultDividerWidth: Double = 10
    /// Layout width for the macOS and wide iPad docked inspector hairline separator (PA-438, PA-445);
    /// the interactive drag/hover target overlays around this 1 pt seam without
    /// introducing a visible gutter.
    public static let macDividerWidth: Double = 1
    /// Default horizontal width increment/decrement (in points) for VoiceOver
    /// adjustable actions on the split divider (PA-438, PA-445).
    public static let defaultAccessibilityStepWidth: Double = 40
    /// Minimum width for the primary (Chat / Terminal) pane when docked.
    public static let minPrimaryPaneWidth: Double = 280
    /// Minimum width for the inspector (Diff / Files / Terminal / Artifacts) pane when docked.
    public static let minInspectorPaneWidth: Double = 260
    /// Minimum container width required to show a comfortable side-by-side split without
    /// chrome overlap (`minPrimaryPaneWidth + defaultDividerWidth + minInspectorPaneWidth + margin`).
    public static let minDockedContainerWidth: Double = 600
    /// Minimum detail-area width (excluding any docked sidebar) required to dock the
    /// wide iPad inspector side-by-side in landscape (PA-445). On an 11-inch iPad in
    /// landscape (1180 pt total − 304 pt sidebar = 876 pt detail), all three panes fit
    /// cleanly; as a Stage Manager / Split View window shrinks, the inspector gives way
    /// to a sheet first before the sidebar collapses.
    public static let wideIPadMinDockedDetailWidth: Double = 660
    /// Minimum macOS window width required to dock the inspector side-by-side alongside
    /// a primary pane that also hosts a visible sidebar column (PA-434).
    public static let minMacSidebarDockedWindowWidth: Double = 880

    /// Default primary-pane ratio tailored to each device class.
    public static func defaultPrimaryRatio(for deviceClass: WorkspaceDeviceClass) -> Double {
        switch deviceClass {
        case .ipadLandscape:
            return ipadLandscapeDefaultPrimaryRatio
        case .iphone, .ipadPortrait, .mac:
            return defaultPrimaryRatio
        }
    }

    /// Resolves docked vs. sheet inspector presentation for the redesigned wide iPad
    /// shell (PA-445):
    /// - Portrait ALWAYS presents as a sheet.
    /// - Landscape docks side-by-side only when `detailWidth >= wideIPadMinDockedDetailWidth`;
    ///   otherwise yields to a sheet first so the sidebar and chat stay usable.
    public static func wideIPadPresentationMode(
        isLandscape: Bool,
        detailWidth: Double
    ) -> WorkspaceSplitPresentationMode {
        guard isLandscape, detailWidth.isFinite, detailWidth >= wideIPadMinDockedDetailWidth else {
            return .sheet
        }
        return .dockedSideBySide
    }

    /// Clamps a primary-pane ratio into `[minPrimaryRatio, maxPrimaryRatio]`, falling back
    /// to `defaultPrimaryRatio` on `NaN` or non-finite inputs.
    public static func clampRatio(_ ratio: Double) -> Double {
        guard ratio.isFinite else { return defaultPrimaryRatio }
        return min(max(ratio, minPrimaryRatio), maxPrimaryRatio)
    }

    /// Determines whether the inspector should render docked side-by-side or collapse to a sheet.
    ///
    /// - Compact size class (iPhone, iPad narrow 1/3 Split View / Slide Over) ALWAYS collapses to `.sheet`.
    /// - Regular-width iPad (landscape & portrait wide) and macOS dock side-by-side whenever
    ///   `containerWidth >= minDockedContainerWidth`.
    public static func presentationMode(
        isRegularWidth: Bool,
        containerWidth: Double,
        isMac: Bool = false
    ) -> WorkspaceSplitPresentationMode {
        guard containerWidth.isFinite, containerWidth >= minDockedContainerWidth else {
            return .sheet
        }
        if isMac || isRegularWidth {
            return .dockedSideBySide
        }
        return .sheet
    }

    /// Resolves docked vs. sheet inspector presentation for macOS windows, accounting for
    /// whether the primary pane already displays a sidebar column (Native Fast-Path).
    public static func macWindowPresentationMode(
        windowWidth: Double,
        hasSidebarColumn: Bool
    ) -> WorkspaceSplitPresentationMode {
        guard windowWidth.isFinite else { return .sheet }
        let threshold = hasSidebarColumn ? minMacSidebarDockedWindowWidth : minDockedContainerWidth
        return windowWidth >= threshold ? .dockedSideBySide : .sheet
    }

    /// True when the user is on a regular-width iPad whose detail column is currently
    /// narrowed below `minDockedContainerWidth` (e.g. iPad Portrait with sidebar open),
    /// signaling that collapsing the outer `NavigationSplitView` sidebar will unlock
    /// full-width side-by-side docking without overlap.
    public static func shouldAutoCollapseOuterSidebarForDocking(
        isPad: Bool,
        isRegularWidth: Bool,
        currentDetailWidth: Double
    ) -> Bool {
        guard isPad, isRegularWidth, currentDetailWidth.isFinite else { return false }
        return currentDetailWidth > 0 && currentDetailWidth < minDockedContainerWidth
    }

    /// Resolves exact primary / divider / inspector widths that sum to `totalWidth` while
    /// honoring both ratio bounds and minimum pane pixel widths whenever `totalWidth` permits.
    public static func resolvePaneWidths(
        totalWidth: Double,
        primaryRatio: Double,
        dividerWidth: Double = defaultDividerWidth
    ) -> WorkspaceSplitPaneWidths {
        let safeTotal = totalWidth.isFinite ? max(0, totalWidth) : 0
        let safeDivider = dividerWidth.isFinite ? max(0, min(dividerWidth, safeTotal)) : 0
        let available = max(0, safeTotal - safeDivider)
        guard available > 0 else {
            return WorkspaceSplitPaneWidths(primaryWidth: 0, dividerWidth: safeDivider, inspectorWidth: 0)
        }

        let clampedRatio = clampRatio(primaryRatio)
        var primary = (available * clampedRatio).rounded()

        if available >= minPrimaryPaneWidth + minInspectorPaneWidth {
            primary = min(max(primary, minPrimaryPaneWidth), available - minInspectorPaneWidth)
        } else {
            // Container is smaller than both minimums combined; split proportionally without negative widths.
            primary = min(max(primary, 0), available)
        }

        let inspector = max(0, available - primary)
        return WorkspaceSplitPaneWidths(
            primaryWidth: primary,
            dividerWidth: safeDivider,
            inspectorWidth: inspector
        )
    }

    /// Direction for discrete inspector-width adjustments (e.g. VoiceOver adjustable actions).
    public enum InspectorWidthAdjustmentDirection: Equatable, Hashable, Sendable {
        /// Widens the right-hand inspector pane (moves the split divider left).
        case widenInspector
        /// Narrows the right-hand inspector pane (moves the split divider right).
        case narrowInspector
    }

    /// Returns the default primary-pane ratio used to reset the split divider
    /// (e.g. double-clicking the divider).
    public static func resetPrimaryRatio() -> Double {
        defaultPrimaryRatio
    }

    /// Computes a newly clamped primary ratio after dragging the split divider horizontally.
    ///
    /// Starts from the currently rendered (min-width-clamped) primary width so dragging
    /// away from a minimum-width stop responds immediately without a dead zone.
    public static func updatedRatio(
        startingRatio: Double,
        dragTranslationX: Double,
        totalWidth: Double,
        dividerWidth: Double = defaultDividerWidth
    ) -> Double {
        let base = clampRatio(startingRatio)
        guard dragTranslationX.isFinite, totalWidth.isFinite else { return base }
        let safeDivider = dividerWidth.isFinite ? max(0, dividerWidth) : 0
        let available = totalWidth - safeDivider
        guard available > 0 else { return base }

        var currentPrimary = available * base
        if available >= minPrimaryPaneWidth + minInspectorPaneWidth {
            currentPrimary = min(max(currentPrimary, minPrimaryPaneWidth), available - minInspectorPaneWidth)
        }
        var nextPrimary = currentPrimary + dragTranslationX
        if available >= minPrimaryPaneWidth + minInspectorPaneWidth {
            nextPrimary = min(max(nextPrimary, minPrimaryPaneWidth), available - minInspectorPaneWidth)
        }
        return clampRatio(nextPrimary / available)
    }

    /// Computes a newly clamped primary ratio after stepping the inspector wider or
    /// narrower by `stepWidth` points (used for VoiceOver adjustable actions).
    public static func steppedRatio(
        currentRatio: Double,
        direction: InspectorWidthAdjustmentDirection,
        stepWidth: Double = defaultAccessibilityStepWidth,
        totalWidth: Double,
        dividerWidth: Double = defaultDividerWidth
    ) -> Double {
        guard stepWidth.isFinite, stepWidth > 0 else { return clampRatio(currentRatio) }
        let deltaX: Double
        switch direction {
        case .widenInspector:
            deltaX = -stepWidth
        case .narrowInspector:
            deltaX = stepWidth
        }
        return updatedRatio(
            startingRatio: currentRatio,
            dragTranslationX: deltaX,
            totalWidth: totalWidth,
            dividerWidth: dividerWidth
        )
    }

    /// Returns the ordered inspector tabs supported for a given primary view context.
    public static func availableTabs(
        hasGitDiff: Bool,
        hasWorkspaceFiles: Bool,
        hasPairedTerminalCwd: Bool,
        hasArtifacts: Bool
    ) -> [WorkspaceInspectorTab] {
        var tabs: [WorkspaceInspectorTab] = []
        if hasGitDiff { tabs.append(.diff) }
        if hasWorkspaceFiles { tabs.append(.code) }
        if hasPairedTerminalCwd { tabs.append(.terminal) }
        if hasArtifacts { tabs.append(.artifacts) }
        if tabs.isEmpty {
            return [.artifacts]
        }
        return tabs
    }

    /// Resolves a valid active tab from a preferred tab against the current context's available tabs.
    public static func resolveTab(
        preferred: WorkspaceInspectorTab,
        available: [WorkspaceInspectorTab]
    ) -> WorkspaceInspectorTab {
        if available.contains(preferred) {
            return preferred
        }
        return available.first ?? .diff
    }
}

/// Persists **strictly non-secret UI layout preferences** (last chosen inspector tab
/// and split ratio per `WorkspaceDeviceClass`) in `UserDefaults`.
///
/// Never stores session IDs, host IDs, file paths, branch names, diffs, or prompts.
public final class WorkspaceSplitPreferencesStore: @unchecked Sendable {
    public static let keyPrefix = "com.shifamily.pocketagent.workspaceSplit.v1."

    private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    public func tabKey(for deviceClass: WorkspaceDeviceClass) -> String {
        "\(Self.keyPrefix)tab.\(deviceClass.rawValue)"
    }

    public func ratioKey(for deviceClass: WorkspaceDeviceClass) -> String {
        "\(Self.keyPrefix)ratio.\(deviceClass.rawValue)"
    }

    public func loadTab(for deviceClass: WorkspaceDeviceClass) -> WorkspaceInspectorTab {
        guard let raw = defaults.string(forKey: tabKey(for: deviceClass)),
              let parsed = WorkspaceInspectorTab(rawValue: raw) else {
            return deviceClass == .iphone ? .diff : .info
        }
        if deviceClass == .iphone && parsed == .info {
            return .diff
        }
        return parsed
    }

    public func saveTab(_ tab: WorkspaceInspectorTab, for deviceClass: WorkspaceDeviceClass) {
        defaults.set(tab.rawValue, forKey: tabKey(for: deviceClass))
    }

    public func loadPrimaryRatio(for deviceClass: WorkspaceDeviceClass) -> Double {
        let key = ratioKey(for: deviceClass)
        guard defaults.object(forKey: key) != nil else {
            return WorkspaceSplitLayoutCalculator.defaultPrimaryRatio(for: deviceClass)
        }
        return WorkspaceSplitLayoutCalculator.clampRatio(defaults.double(forKey: key))
    }

    public func savePrimaryRatio(_ ratio: Double, for deviceClass: WorkspaceDeviceClass) {
        let clamped = WorkspaceSplitLayoutCalculator.clampRatio(ratio)
        defaults.set(clamped, forKey: ratioKey(for: deviceClass))
    }

    public func resetAllPreferences() {
        for deviceClass in WorkspaceDeviceClass.allCases {
            defaults.removeObject(forKey: tabKey(for: deviceClass))
            defaults.removeObject(forKey: ratioKey(for: deviceClass))
        }
    }
}

/// Strictly in-memory paired PTY terminal binding inside the docked inspector pane.
public struct WorkspacePairedTerminalBinding: Equatable, Hashable, Sendable {
    public let sessionID: String
    public let hostID: String?
    public let cwd: String
    public let title: String
    public let adopted: Bool
    public let skipPermissionsEnabled: Bool

    public init(
        sessionID: String,
        hostID: String?,
        cwd: String,
        title: String,
        adopted: Bool = false,
        skipPermissionsEnabled: Bool = false
    ) {
        self.sessionID = sessionID
        self.hostID = hostID
        self.cwd = cwd
        self.title = title
        self.adopted = adopted
        self.skipPermissionsEnabled = skipPermissionsEnabled
    }
}

// MARK: - Deferred Inspector Sheet Actions (PA-434, Strictly Memory-Only)

/// Actions triggered from inside the macOS workspace inspector that present a sibling
/// sheet on the parent window or navigate the underlying window surface.
///
/// In narrow windows where the inspector itself is presented as a window sheet, SwiftUI
/// cannot present a second sheet from the same parent while the inspector sheet is still
/// up, and navigation would occur hidden behind it. These actions are sequenced through
/// `WorkspaceInspectorPendingActionQueue`: the inspector sheet dismisses first and the
/// action runs only after dismissal completes, while staying strictly in memory and
/// wiping immediately on App Lock, logout, memory wipe, server switch, or close.
public enum WorkspaceInspectorDeferredAction: Equatable, Hashable, Sendable {
    case openWorktreeManager(hostID: String?, cwd: String? = nil)
    case openFullDiffViewer(DiffViewerOpenRequest)
    case openFullFileBrowser(FileBrowserOpenRequest)
    case openRouteInWindow(hashRoute: String)
    case selectTarget(FastPathTargetSelection)
    case openDocWorkspace(workspaceID: String, workspaceName: String, hostID: String?)
    case openVoiceMode
    case openBrowser(NativeBrowserOpenRequest)
    case openMacroEditor
}

/// Ticket issued when an inspector sheet finishes dismissing and hands off a previously
/// queued action for next-runloop execution. Bound to a monotonic `generation` counter
/// and `profileID` so any intervening App Lock, logout, server switch, or inspector
/// reopen invalidates execution before it runs.
public struct WorkspaceInspectorPendingActionTicket<Action: Equatable & Sendable>: Equatable, Sendable {
    public let action: Action
    public let profileID: UUID
    public let generation: UInt64

    public init(action: Action, profileID: UUID, generation: UInt64) {
        self.action = action
        self.profileID = profileID
        self.generation = generation
    }
}

/// Pure Foundation-only single-slot sequencing state machine for inspector actions that
/// must wait for narrow-window sheet dismissal before executing.
public struct WorkspaceInspectorPendingActionQueue<Action: Equatable & Sendable>: Equatable, Sendable {
    public private(set) var pending: WorkspaceInspectorPendingActionTicket<Action>?
    public private(set) var generation: UInt64 = 0

    public init() {}

    public var hasPendingAction: Bool {
        pending != nil
    }

    @discardableResult
    public mutating func enqueue(
        _ action: Action,
        profileID: UUID,
        isLocked: Bool,
        isAuthenticated: Bool
    ) -> Bool {
        guard AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked: isLocked),
              isAuthenticated else {
            wipe()
            return false
        }
        generation &+= 1
        pending = WorkspaceInspectorPendingActionTicket(
            action: action,
            profileID: profileID,
            generation: generation
        )
        return true
    }

    /// Atomically consumes the pending action when the inspector sheet finishes dismissing.
    public mutating func takeOnDismiss(
        isLocked: Bool,
        isAuthenticated: Bool,
        activeProfileID: UUID?
    ) -> WorkspaceInspectorPendingActionTicket<Action>? {
        guard let candidate = pending else { return nil }
        pending = nil
        guard AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked: isLocked),
              isAuthenticated,
              let activeProfileID,
              activeProfileID == candidate.profileID,
              candidate.generation == generation else {
            generation &+= 1
            return nil
        }
        return candidate
    }

    /// Re-checks validity on the next runloop turn right before executing a taken ticket.
    public func shouldExecute(
        _ ticket: WorkspaceInspectorPendingActionTicket<Action>,
        isLocked: Bool,
        isAuthenticated: Bool,
        activeProfileID: UUID?
    ) -> Bool {
        guard AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked: isLocked),
              isAuthenticated,
              let activeProfileID,
              activeProfileID == ticket.profileID else {
            return false
        }
        return ticket.generation == generation
    }

    /// Immediately clears any pending action and advances `generation` so both queued
    /// entries and already-taken tickets are invalidated.
    public mutating func wipe() {
        pending = nil
        generation &+= 1
    }
}

/// `@MainActor` coordinator managing inspector visibility, active tab, clamped split ratio,
/// turn-completion auto-refresh triggers, and paired PTY terminal attachment.
///
/// Privacy & App Lock invariants:
/// - Persists ONLY non-secret `WorkspaceInspectorTab` and `primaryRatio` per `WorkspaceDeviceClass`.
/// - All session/terminal bindings, errors, and open states live strictly in memory and are
///   wiped immediately on App Lock, logout, server switch, or server deletion.
@MainActor
public final class WorkspaceInspectorStore: ObservableObject {
    @Published public private(set) var isInspectorOpen: Bool = false
    @Published public private(set) var selectedTab: WorkspaceInspectorTab = .diff
    @Published public private(set) var primaryRatio: Double = WorkspaceSplitLayoutCalculator.defaultPrimaryRatio
    @Published public private(set) var activeDeviceClass: WorkspaceDeviceClass = .ipadLandscape
    /// Incremented whenever the adjacent chat finishes a streaming turn so the embedded
    /// Git Diff inspector automatically refreshes without manual tapping.
    @Published public private(set) var diffAutoRefreshToken: Int = 0
    /// Strictly memory-only requested relative file path to focus in the Changes (Diff) tab (PA-441).
    @Published public private(set) var pendingDiffFilePath: String?
    /// Monotonic token bumped on each `openDiffFile(_:isLocked:)` request.
    @Published public private(set) var pendingDiffFileSelectionToken: UInt64 = 0
    /// Strictly memory-only requested relative file path to open in the Files (Code Reader) tab (PA-445).
    @Published public private(set) var pendingCodeFilePath: String?
    /// Monotonic token bumped on each `openCodeFile(_:isLocked:)` request.
    @Published public private(set) var pendingCodeFileSelectionToken: UInt64 = 0
    /// Strictly memory-only paired shell attachment for the Terminal inspector tab.
    @Published public private(set) var pairedTerminal: WorkspacePairedTerminalBinding?
    @Published public private(set) var isStartingPairedTerminal: Bool = false
    @Published public private(set) var pairedTerminalError: String?

    private let preferences: WorkspaceSplitPreferencesStore
    private var isLocked: Bool = false
    private var pendingActionQueue = WorkspaceInspectorPendingActionQueue<WorkspaceInspectorDeferredAction>()
    /// Strictly memory-only per-tab scroll offsets so rotating between docked (landscape)
    /// and sheet (portrait) restores the exact scroll position without disk persistence (PA-445).
    private var scrollOffsetsByTab: [WorkspaceInspectorTab: Double] = [:]
    private var scrollOffsetScopeID: String?

    public var hasPendingSheetAction: Bool {
        pendingActionQueue.hasPendingAction
    }

    public init(
        preferences: WorkspaceSplitPreferencesStore = WorkspaceSplitPreferencesStore(),
        initialDeviceClass: WorkspaceDeviceClass = .ipadLandscape
    ) {
        self.preferences = preferences
        self.activeDeviceClass = initialDeviceClass
        self.selectedTab = preferences.loadTab(for: initialDeviceClass)
        self.primaryRatio = preferences.loadPrimaryRatio(for: initialDeviceClass)
    }

    public func updateDeviceClass(_ deviceClass: WorkspaceDeviceClass) {
        guard deviceClass != activeDeviceClass else { return }
        activeDeviceClass = deviceClass
        // Rotating with the inspector open must preserve the active tab (PA-445);
        // only reload the persisted per-device-class tab when the inspector is closed.
        if !isInspectorOpen {
            selectedTab = preferences.loadTab(for: deviceClass)
        }
        primaryRatio = preferences.loadPrimaryRatio(for: deviceClass)
    }

    public func setLocked(_ locked: Bool) {
        isLocked = locked
        if locked {
            clearTransientState()
        }
    }

    public func toggleInspector(isLocked: Bool? = nil) {
        let locked = isLocked ?? self.isLocked
        guard AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked: locked) else {
            clearTransientState()
            return
        }
        pendingActionQueue.wipe()
        isInspectorOpen.toggle()
    }

    public func openInspector(tab: WorkspaceInspectorTab? = nil, isLocked: Bool? = nil) {
        let locked = isLocked ?? self.isLocked
        guard AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked: locked) else {
            clearTransientState()
            return
        }
        pendingActionQueue.wipe()
        if let tab {
            selectTab(tab)
        }
        isInspectorOpen = true
    }

    /// Opens the inspector directly to the Changes (Diff) tab focused on `relativePath` (PA-441).
    public func openDiffFile(_ relativePath: String, isLocked: Bool? = nil) {
        let locked = isLocked ?? self.isLocked
        guard AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked: locked) else {
            clearTransientState()
            return
        }
        let cleaned = relativePath
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "\\", with: "/")
        guard !cleaned.isEmpty else {
            openInspector(tab: .diff, isLocked: locked)
            return
        }
        pendingActionQueue.wipe()
        pendingDiffFilePath = cleaned
        pendingDiffFileSelectionToken &+= 1
        selectTab(.diff)
        isInspectorOpen = true
        diffAutoRefreshToken &+= 1
    }

    /// Opens the inspector directly to the Files (Code Reader) tab focused on `relativePath` (PA-445).
    public func openCodeFile(_ relativePath: String, isLocked: Bool? = nil) {
        let locked = isLocked ?? self.isLocked
        guard AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked: locked) else {
            clearTransientState()
            return
        }
        let cleaned = relativePath
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "\\", with: "/")
        guard !cleaned.isEmpty else {
            openInspector(tab: .code, isLocked: locked)
            return
        }
        pendingActionQueue.wipe()
        pendingCodeFilePath = cleaned
        pendingCodeFileSelectionToken &+= 1
        selectTab(.code)
        isInspectorOpen = true
    }

    /// Saves a tab's vertical scroll offset strictly in memory for docked <-> sheet
    /// transitions (PA-445). Ignored while locked.
    public func saveScrollOffset(_ offsetY: Double, for tab: WorkspaceInspectorTab, scopeID: String) {
        guard !isLocked, offsetY.isFinite, offsetY >= 0, !scopeID.isEmpty else { return }
        if scrollOffsetScopeID != scopeID {
            scrollOffsetsByTab.removeAll()
            scrollOffsetScopeID = scopeID
        }
        scrollOffsetsByTab[tab] = offsetY
    }

    /// Returns the in-memory vertical scroll offset saved for `(tab, scopeID)`, or `nil`
    /// while locked or after scope change / wipe.
    public func scrollOffset(for tab: WorkspaceInspectorTab, scopeID: String) -> Double? {
        guard !isLocked, scrollOffsetScopeID == scopeID else { return nil }
        return scrollOffsetsByTab[tab]
    }

    public func clearScrollOffsets() {
        scrollOffsetsByTab.removeAll()
        scrollOffsetScopeID = nil
    }

    public func closeInspector() {
        guard isInspectorOpen else { return }
        pendingActionQueue.wipe()
        isInspectorOpen = false
    }

    /// Queues an inspector action triggered from narrow-window sheet mode and dismisses
    /// the inspector sheet so the action executes cleanly after dismissal completes.
    @discardableResult
    public func requestDeferredActionFromSheet(
        _ action: WorkspaceInspectorDeferredAction,
        profileID: UUID,
        isLocked: Bool? = nil,
        isAuthenticated: Bool = true
    ) -> Bool {
        let locked = isLocked ?? self.isLocked
        guard AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked: locked),
              isAuthenticated else {
            clearTransientState()
            return false
        }
        guard isInspectorOpen else {
            return false
        }
        let queued = pendingActionQueue.enqueue(
            action,
            profileID: profileID,
            isLocked: locked,
            isAuthenticated: isAuthenticated
        )
        guard queued else {
            clearTransientState()
            return false
        }
        isInspectorOpen = false
        return true
    }

    /// Atomically consumes a queued sheet action inside the inspector sheet's `onDismiss`.
    public func takePendingActionOnSheetDismiss(
        isLocked: Bool? = nil,
        isAuthenticated: Bool = true,
        activeProfileID: UUID?
    ) -> WorkspaceInspectorPendingActionTicket<WorkspaceInspectorDeferredAction>? {
        let locked = isLocked ?? self.isLocked
        return pendingActionQueue.takeOnDismiss(
            isLocked: locked,
            isAuthenticated: isAuthenticated,
            activeProfileID: activeProfileID
        )
    }

    /// Validates a taken deferred-action ticket on the next runloop turn right before execution.
    public func shouldExecuteDeferredAction(
        _ ticket: WorkspaceInspectorPendingActionTicket<WorkspaceInspectorDeferredAction>,
        isLocked: Bool? = nil,
        isAuthenticated: Bool = true,
        activeProfileID: UUID?
    ) -> Bool {
        let locked = isLocked ?? self.isLocked
        return pendingActionQueue.shouldExecute(
            ticket,
            isLocked: locked,
            isAuthenticated: isAuthenticated,
            activeProfileID: activeProfileID
        )
    }

    public func clearPendingAction() {
        pendingActionQueue.wipe()
    }

    public func selectTab(_ tab: WorkspaceInspectorTab) {
        selectedTab = tab
        preferences.saveTab(tab, for: activeDeviceClass)
    }

    public func setPrimaryRatio(_ ratio: Double, persist: Bool = true) {
        let clamped = WorkspaceSplitLayoutCalculator.clampRatio(ratio)
        primaryRatio = clamped
        if persist {
            preferences.savePrimaryRatio(clamped, for: activeDeviceClass)
        }
    }

    /// Resets the split divider to the active device class's default primary ratio
    /// (e.g. double-clicking or double-tapping the divider) and optionally persists it.
    public func resetPrimaryRatio(persist: Bool = true) {
        setPrimaryRatio(
            WorkspaceSplitLayoutCalculator.defaultPrimaryRatio(for: activeDeviceClass),
            persist: persist
        )
    }

    /// Adjusts the inspector pane wider or narrower by one step (e.g. VoiceOver
    /// adjustable increment/decrement) while honoring ratio bounds and minimum pane widths.
    public func adjustInspectorWidth(
        _ direction: WorkspaceSplitLayoutCalculator.InspectorWidthAdjustmentDirection,
        stepWidth: Double = WorkspaceSplitLayoutCalculator.defaultAccessibilityStepWidth,
        totalWidth: Double,
        dividerWidth: Double = WorkspaceSplitLayoutCalculator.defaultDividerWidth,
        persist: Bool = true
    ) {
        let next = WorkspaceSplitLayoutCalculator.steppedRatio(
            currentRatio: primaryRatio,
            direction: direction,
            stepWidth: stepWidth,
            totalWidth: totalWidth,
            dividerWidth: dividerWidth
        )
        setPrimaryRatio(next, persist: persist)
    }

    /// Called when the adjacent `NativeChatView` completes a turn (`isStreaming`: `true -> false`).
    /// Triggers a live refresh of the embedded Git Diff pane when the inspector is open.
    public func notifyAdjacentTurnCompleted(isLocked: Bool? = nil) {
        let locked = isLocked ?? self.isLocked
        guard !locked, isInspectorOpen else { return }
        diffAutoRefreshToken &+= 1
    }

    public func bindPairedTerminal(_ binding: WorkspacePairedTerminalBinding?) {
        guard !isLocked else {
            pairedTerminal = nil
            pairedTerminalError = nil
            return
        }
        pairedTerminal = binding
        if binding != nil {
            pairedTerminalError = nil
        }
    }

    public func clearPairedTerminal() {
        pairedTerminal = nil
        pairedTerminalError = nil
        isStartingPairedTerminal = false
    }

    /// Launches a fresh PTY shell in `cwd` (strictly `skipPermissions: false`) via the
    /// existing `NativeSessionLauncherService` and binds it to the Terminal inspector tab.
    public func launchPairedShell(
        profile: ServerProfile,
        hostID: String?,
        cwd: String,
        launcher: NativeSessionLauncherService
    ) async {
        guard AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked: isLocked),
              AppLockPolicy.allowsNativeTerminalNetworkActivity(isLocked: isLocked) else {
            clearTransientState()
            return
        }
        let trimmedCwd = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedCwd.isEmpty else {
            pairedTerminalError = "Workspace directory is unavailable for this session."
            return
        }
        isStartingPairedTerminal = true
        pairedTerminalError = nil
        defer { isStartingPairedTerminal = false }

        let draft = NativeCodingSessionLaunchDraft(
            hostID: hostID,
            agent: "shell",
            cwd: trimmedCwd,
            transport: .terminal,
            skipPermissions: false,
            worktreeMode: .main
        )
        let shellOption = NativeLaunchAgentOption(
            id: "shell",
            displayName: "Shell",
            description: "Interactive PTY shell",
            available: true,
            transports: [.terminal],
            defaultTransport: .terminal,
            supportsSkipPermissions: false,
            forcesSkipPermissions: false
        )
        do {
            let created = try await launcher.launchCodingSession(
                profile: profile,
                draft: draft,
                agentOption: shellOption
            )
            guard !isLocked else {
                clearTransientState()
                return
            }
            pairedTerminal = WorkspacePairedTerminalBinding(
                sessionID: created.id,
                hostID: created.hostID,
                cwd: created.cwd ?? trimmedCwd,
                title: created.title,
                adopted: created.adopted,
                skipPermissionsEnabled: created.skipPermissionsEnabled
            )
            pairedTerminalError = nil
        } catch {
            guard !isLocked else {
                clearTransientState()
                return
            }
            pairedTerminalError = error.localizedDescription
        }
    }

    /// Immediately closes the inspector and wipes all session-scoped transient state
    /// (paired terminal binding, deferred sheet actions, errors, refresh counters) on App Lock,
    /// logout, server switch, or server deletion. Preserves non-secret UI preferences only.
    public func clearTransientState() {
        isInspectorOpen = false
        pendingActionQueue.wipe()
        pairedTerminal = nil
        isStartingPairedTerminal = false
        pairedTerminalError = nil
        diffAutoRefreshToken = 0
        pendingDiffFilePath = nil
        pendingDiffFileSelectionToken = 0
        pendingCodeFilePath = nil
        pendingCodeFileSelectionToken = 0
        scrollOffsetsByTab.removeAll()
        scrollOffsetScopeID = nil
    }
}

// MARK: - macOS WebView Route -> Inspector Context Parser (PA-401 Round 1)

/// Parsed active session/chat/host target extracted from a `MacShellWindowView`
/// `WKWebView` hash route so the docked macOS Inspector automatically follows the
/// open session on both standalone and Hub origins.
public struct MacInspectorRouteTarget: Equatable, Hashable, Sendable {
    public let hostID: String?
    public let sessionID: String?
    public let kind: DiffViewerTargetKind?

    public init(
        hostID: String? = nil,
        sessionID: String? = nil,
        kind: DiffViewerTargetKind? = nil
    ) {
        self.hostID = hostID
        self.sessionID = sessionID
        self.kind = kind
    }

    public var diffRequest: DiffViewerOpenRequest? {
        guard let sessionID, let kind,
              NativeChromeValidator.isValidOpaqueID(sessionID) else {
            return nil
        }
        let safeHost = hostID.flatMap { NativeChromeValidator.isValidOpaqueID($0) ? $0 : nil }
        return DiffViewerOpenRequest(
            sessionId: sessionID,
            hostId: safeHost,
            kind: kind,
            initialTab: kind == .plannerChat ? .artifacts : .diff
        )
    }
}

public enum MacInspectorRouteParser {
    /// Parses `#/s/<sessionId>`, `#/h/<hostId>/s/<sessionId>`, `#/planner/<chatId>`,
    /// `#/h/<hostId>/planner/<chatId>`, or `#/h/<hostId>/...` from a same-origin URL.
    public static func parse(url: URL?) -> MacInspectorRouteTarget {
        guard let fragment = url?.fragment, !fragment.isEmpty else {
            return MacInspectorRouteTarget()
        }
        return parse(hashRoute: "#\(fragment)")
    }

    public static func parse(hashRoute: String) -> MacInspectorRouteTarget {
        let trimmed = hashRoute.trimmingCharacters(in: .whitespacesAndNewlines)
        let stripped = trimmed.hasPrefix("#") ? String(trimmed.dropFirst()) : trimmed
        let pathOnly = stripped.split(separator: "?", maxSplits: 1).first.map(String.init) ?? stripped
        let parts = pathOnly.split(separator: "/", omittingEmptySubsequences: true).map {
            String($0).removingPercentEncoding ?? String($0)
        }
        guard !parts.isEmpty else { return MacInspectorRouteTarget() }

        var index = 0
        var hostID: String?
        if parts.count >= 2 && parts[0] == "h" {
            let candidateHost = parts[1]
            if isSafeRouteOpaqueID(candidateHost) {
                hostID = candidateHost
            }
            index = 2
        }

        guard index + 1 < parts.count else {
            return MacInspectorRouteTarget(hostID: hostID)
        }

        let section = parts[index]
        let opaqueID = parts[index + 1]
        guard isSafeRouteOpaqueID(opaqueID) else {
            return MacInspectorRouteTarget(hostID: hostID)
        }

        switch section {
        case "s":
            return MacInspectorRouteTarget(hostID: hostID, sessionID: opaqueID, kind: .session)
        case "planner":
            return MacInspectorRouteTarget(hostID: hostID, sessionID: opaqueID, kind: .plannerChat)
        default:
            return MacInspectorRouteTarget(hostID: hostID)
        }
    }

    private static func isSafeRouteOpaqueID(_ value: String) -> Bool {
        NativeChromeValidator.isValidOpaqueID(value) && !value.contains("..")
    }
}

// MARK: - macOS Inspector Session & Generation State Machine (PA-401 Round 2)

/// Snapshot token capturing the exact inspector scope `(profile, host, session, kind)`
/// and monotonic generation counter at the moment an async request starts, so any late
/// response arriving after a server switch, host switch, session change, tab change,
/// or logout is strictly discarded.
public struct MacInspectorFetchToken: Equatable, Hashable, Sendable {
    public let generation: UInt64
    public let profileID: UUID
    public let hostID: String?
    public let sessionID: String?
    public let sessionKind: DiffViewerTargetKind

    public init(
        generation: UInt64,
        profileID: UUID,
        hostID: String?,
        sessionID: String?,
        sessionKind: DiffViewerTargetKind
    ) {
        self.generation = generation
        self.profileID = profileID
        self.hostID = hostID
        self.sessionID = sessionID
        self.sessionKind = sessionKind
    }
}

/// Outcome of applying a `WKWebView` URL to `MacInspectorSessionState`.
public struct MacInspectorRouteApplyResult: Equatable, Sendable {
    public let didChangeHost: Bool
    public let didChangeSession: Bool

    public var requiresSubstoreReset: Bool {
        didChangeHost || didChangeSession
    }

    public static let unchanged = MacInspectorRouteApplyResult(
        didChangeHost: false,
        didChangeSession: false
    )

    public init(didChangeHost: Bool, didChangeSession: Bool) {
        self.didChangeHost = didChangeHost
        self.didChangeSession = didChangeSession
    }
}

/// Pure Foundation-only state machine for `MacWorkspaceInspectorView` enforcing:
/// 1. Full memory wipe on server switch (`wipeAll(nextProfileID:)`), logout, or close.
/// 2. Unified per-session reset (`selectSession(sessionID:kind:)`) used by BOTH the
///    manual session picker AND WebView route sync (`applyRoute(url:profile:)`), ensuring
///    `diffCwd`, `diffDocument`, `artifacts`, `selectedFilePath`, and `selectedCodeLine`
///    never leak from the previous session (including coding session -> planner chat).
/// 3. Monotonic generation counters (`fleetGeneration`, `contentGeneration`) bumped on
///    every scope/selection/fetch change so late async responses are strictly discarded.
public struct MacInspectorSessionState: Equatable, Sendable {
    public var activeProfileID: UUID?
    public var hosts: [FleetHostItem] = []
    public var selectedHostID: String?
    public var sessions: [FleetSessionItem] = []
    public var shells: [FleetSessionItem] = []
    public var plannerChats: [FleetPlannerChatItem] = []
    public var projects: [FleetProjectItem] = []
    public var selectedSessionID: String?
    public var selectedSessionKind: DiffViewerTargetKind = .session
    public var diffDocument: GitDiffDocument = .empty
    public var diffCwd: String = ""
    public var diffError: String?
    public var isLoadingDiff: Bool = false
    public var selectedDiffFilePath: String?
    public var artifacts: [DiffViewerArtifactItem] = []
    public var artifactsError: String?
    public var isLoadingArtifacts: Bool = false
    public var selectedFilePath: String?
    public var selectedCodeLine: Int?
    public var terminalCommandDraft: String = ""

    // Strictly in-memory Info tab metadata fetched on demand when inspecting outside
    // the active NativeChatStore (e.g. WebView mode or a different session picked in Inspector).
    public var fetchedSessionMetadata: NativeChatSessionMetadata?
    public var fetchedPlannerMetadata: NativeChatPlannerMetadata?
    public var fetchedDocWorkspaces: [NativeChatAttachedDocWorkspace] = []
    public var fetchedDocWorkspaceFileCount: Int = 0
    public var fetchedGeminiLiveStatus: NativeChatGeminiLiveStatus = .default
    public var fetchedPlannerSubagents: [NativeChatBackgroundTaskItem] = []
    public var fetchedSharedBrowser: NativeChatSharedBrowserScope?
    public var fetchedArtifactsSummary: NativeChatSessionArtifactsSummary = .empty
    public var isLoadingInfo: Bool = false

    /// Bumped on every server switch, host switch, session switch, wipe, or fleet refresh.
    public private(set) var fleetGeneration: UInt64 = 0
    /// Bumped on every server switch, host switch, session switch, wipe, or tab content refresh.
    public private(set) var contentGeneration: UInt64 = 0

    public init(activeProfileID: UUID? = nil) {
        self.activeProfileID = activeProfileID
    }

    public func effectiveHostID(for profile: ServerProfile) -> String? {
        guard profile.kind == .hub else { return nil }
        return selectedHostID
    }

    public var activeSessionItem: FleetSessionItem? {
        guard selectedSessionKind == .session, let sid = selectedSessionID else { return nil }
        return sessions.first(where: { $0.sessionID == sid })
            ?? shells.first(where: { $0.sessionID == sid })
    }

    public var activePlannerChatItem: FleetPlannerChatItem? {
        guard selectedSessionKind == .plannerChat, let cid = selectedSessionID else { return nil }
        return plannerChats.first(where: { $0.chatID == cid })
    }

    /// Active workspace directory for the currently selected coding session.
    /// Returns `nil` for planner chats and never retains a previous session's `diffCwd`
    /// because `selectSession` unconditionally resets `diffCwd`.
    public var activeCwd: String? {
        guard selectedSessionKind == .session else { return nil }
        if !diffCwd.isEmpty { return diffCwd }
        if let cwd = activeSessionItem?.cwd, !cwd.isEmpty { return cwd }
        return nil
    }

    public var matchingWorkspaceShells: [FleetSessionItem] {
        guard let cwd = activeCwd, !cwd.isEmpty else { return [] }
        return shells.filter { shell in
            shell.isLive && shell.cwd == cwd && shell.sessionID != selectedSessionID
        }
    }

    /// Clears ALL server, host, session, diff, artifact, file, and terminal draft state
    /// and bumps both generation counters so any in-flight responses are discarded.
    public mutating func wipeAll(nextProfileID: UUID? = nil) {
        fleetGeneration &+= 1
        contentGeneration &+= 1
        activeProfileID = nextProfileID
        hosts = []
        selectedHostID = nil
        sessions = []
        shells = []
        plannerChats = []
        projects = []
        resetPerSessionFields(sessionID: nil, kind: .session)
    }

    /// Switches Hub target host, clearing sessions/shells and all per-session state,
    /// and bumping both generation counters. Returns `true` if host changed.
    @discardableResult
    public mutating func selectHost(_ newHostID: String?) -> Bool {
        guard selectedHostID != newHostID else { return false }
        fleetGeneration &+= 1
        contentGeneration &+= 1
        selectedHostID = newHostID
        sessions = []
        shells = []
        plannerChats = []
        projects = []
        resetPerSessionFields(sessionID: nil, kind: .session)
        return true
    }

    /// Unified session transition used by BOTH the session picker and `applyRoute`.
    /// Resets every per-session field (`diffCwd`, `diffDocument`, `artifacts`,
    /// `selectedFilePath`, `selectedCodeLine`, errors, loading flags, terminal draft)
    /// and bumps both generation counters so late responses for the previous session
    /// cannot overwrite the newly selected session.
    ///
    /// Returns `true` when the active `(sessionID, kind)` actually changed so callers
    /// can disconnect & wipe `pairedTerminalStore`, clear `fileBrowserStore`, and
    /// clear `inspectorStore.pairedTerminal`.
    @discardableResult
    public mutating func selectSession(sessionID: String?, kind: DiffViewerTargetKind) -> Bool {
        guard selectedSessionID != sessionID || selectedSessionKind != kind else {
            return false
        }
        fleetGeneration &+= 1
        contentGeneration &+= 1
        resetPerSessionFields(sessionID: sessionID, kind: kind)
        return true
    }

    /// Applies a same-origin `WKWebView` URL route to the inspector using the exact same
    /// host/session reset paths as manual pickers. Refuses cross-origin URLs so a stale URL
    /// from Server A can never populate Server B's inspector during server switch.
    @discardableResult
    public mutating func applyRoute(url: URL?, profile: ServerProfile) -> MacInspectorRouteApplyResult {
        guard let url,
              let originGuard = OriginGuard(allowedURLString: profile.urlString),
              originGuard.isSameOriginNavigation(url: url) else {
            return .unchanged
        }
        let parsed = MacInspectorRouteParser.parse(url: url)
        var didChangeHost = false
        var didChangeSession = false

        if profile.kind == .hub,
           let parsedHost = parsed.hostID,
           parsedHost != selectedHostID {
            didChangeHost = selectHost(parsedHost)
        }
        if let parsedSession = parsed.sessionID, let parsedKind = parsed.kind {
            didChangeSession = selectSession(sessionID: parsedSession, kind: parsedKind)
        }
        return MacInspectorRouteApplyResult(
            didChangeHost: didChangeHost,
            didChangeSession: didChangeSession
        )
    }

    /// Starts a new fleet snapshot fetch and returns its validation token.
    public mutating func beginFleetFetchToken(for profileID: UUID) -> MacInspectorFetchToken {
        fleetGeneration &+= 1
        return MacInspectorFetchToken(
            generation: fleetGeneration,
            profileID: profileID,
            hostID: selectedHostID,
            sessionID: selectedSessionID,
            sessionKind: selectedSessionKind
        )
    }

    /// Starts a new active-tab content fetch (diff / artifacts / files) and returns
    /// its validation token. Bumps `contentGeneration` so slower in-flight tab fetches
    /// cannot overwrite newer selections or tab switches.
    public mutating func beginContentFetchToken(for profileID: UUID) -> MacInspectorFetchToken {
        contentGeneration &+= 1
        return MacInspectorFetchToken(
            generation: contentGeneration,
            profileID: profileID,
            hostID: selectedHostID,
            sessionID: selectedSessionID,
            sessionKind: selectedSessionKind
        )
    }

    /// Snapshot token for one-off actions (e.g. downloading an artifact preview) tied to
    /// the current `contentGeneration` without invalidating concurrent tab loads.
    public func currentContentToken(for profileID: UUID) -> MacInspectorFetchToken {
        MacInspectorFetchToken(
            generation: contentGeneration,
            profileID: profileID,
            hostID: selectedHostID,
            sessionID: selectedSessionID,
            sessionKind: selectedSessionKind
        )
    }

    public func isFleetTokenCurrent(_ token: MacInspectorFetchToken, activeProfileID currentProfileID: UUID) -> Bool {
        activeProfileID == currentProfileID
            && token.profileID == currentProfileID
            && fleetGeneration == token.generation
            && selectedHostID == token.hostID
    }

    public func isContentTokenCurrent(_ token: MacInspectorFetchToken, activeProfileID currentProfileID: UUID) -> Bool {
        activeProfileID == currentProfileID
            && token.profileID == currentProfileID
            && contentGeneration == token.generation
            && selectedHostID == token.hostID
            && selectedSessionID == token.sessionID
            && selectedSessionKind == token.sessionKind
    }

    private mutating func resetPerSessionFields(sessionID: String?, kind: DiffViewerTargetKind) {
        selectedSessionID = sessionID
        selectedSessionKind = kind
        diffDocument = .empty
        diffCwd = ""
        diffError = nil
        isLoadingDiff = false
        selectedDiffFilePath = nil
        artifacts = []
        artifactsError = nil
        isLoadingArtifacts = false
        selectedFilePath = nil
        selectedCodeLine = nil
        terminalCommandDraft = ""
        fetchedSessionMetadata = nil
        fetchedPlannerMetadata = nil
        fetchedDocWorkspaces = []
        fetchedDocWorkspaceFileCount = 0
        fetchedGeminiLiveStatus = .default
        fetchedPlannerSubagents = []
        fetchedSharedBrowser = nil
        fetchedArtifactsSummary = .empty
        isLoadingInfo = false
    }
}
