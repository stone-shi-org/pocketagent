#if canImport(UIKit)
import PocketAgentCore
import SwiftUI
import UIKit

/// Context describing the primary coding session / planner chat / terminal being
/// wrapped by `NativeWorkspaceSplitView` so the inspector knows which Diff,
/// Workspace Code Reader, Paired PTY Terminal, Artifacts, and Worktree Manager
/// targets to display (PA-401).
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
}

/// Docked side-by-side IDE Workspace Split Pane (PA-401).
///
/// - Regular-width iPad (landscape & portrait wide) renders a resizable side-by-side
///   split pane hosting `PrimaryContent` (`NativeChatView` or `NativeTerminalView`) on
///   the left and a tabbed Inspector (`Live Git Diff`, `Workspace Code Reader`,
///   `Paired PTY Terminal`, `Session Artifacts`) on the right.
/// - Compact iPhone & narrow iPad Split View cleanly collapse the inspector into a
///   native sheet with zero chrome overlap.
/// - Strictly memory-only; hidden and wiped immediately on App Lock.
public struct NativeWorkspaceSplitView<PrimaryContent: View>: View {
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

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
    public let onAskAgent: (DiffViewerAskAgentPayload) -> DiffViewerAskAgentDeliveryOutcome
    public let onOpenWorktreeManager: (String?, String?) -> Void
    public let onOpenWebRoute: (String, WebViewHandoffReason) -> Void
    public let onOpenMacroEditor: () -> Void
    public let onShowToast: (NativeToastPayload) -> Void
    public let onRequestCollapseOuterSidebar: (() -> Void)?
    public let primaryContent: () -> PrimaryContent

    @State private var containerSize: CGSize = .zero
    @State private var dragStartRatio: Double?
    @State private var awaitingSidebarCollapseForDock: Bool = false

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

    private var presentationMode: WorkspaceSplitPresentationMode {
        WorkspaceSplitLayoutCalculator.presentationMode(
            isRegularWidth: horizontalSizeClass == .regular,
            containerWidth: Double(containerSize.width),
            isMac: false
        )
    }

    private var isInspectorAllowed: Bool {
        AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked: appLock.isLocked)
    }

    private var isDockedVisible: Bool {
        isInspectorAllowed && inspectorStore.isInspectorOpen && presentationMode == .dockedSideBySide
    }

    private var sheetPresentedBinding: Binding<Bool> {
        Binding(
            get: {
                isInspectorAllowed
                    && inspectorStore.isInspectorOpen
                    && presentationMode == .sheet
                    && !awaitingSidebarCollapseForDock
            },
            set: { newValue in
                if !newValue && presentationMode == .sheet && !awaitingSidebarCollapseForDock {
                    inspectorStore.closeInspector()
                }
            }
        )
    }

    private var availableTabs: [WorkspaceInspectorTab] {
        context.availableTabs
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
            let widths = WorkspaceSplitLayoutCalculator.resolvePaneWidths(
                totalWidth: Double(proxy.size.width),
                primaryRatio: inspectorStore.primaryRatio
            )

            HStack(spacing: 0) {
                primaryContent()
                    .frame(
                        width: isDockedVisible ? CGFloat(widths.primaryWidth) : proxy.size.width,
                        height: proxy.size.height
                    )
                    .clipped()

                if isDockedVisible {
                    splitDividerHandle(totalWidth: Double(proxy.size.width))
                        .frame(width: CGFloat(widths.dividerWidth), height: proxy.size.height)

                    inspectorPane(isSheet: false)
                        .frame(width: CGFloat(widths.inspectorWidth), height: proxy.size.height)
                        .clipped()
                        .transition(.move(edge: .trailing))
                        .accessibilityElement(children: .contain)
                        .accessibilityIdentifier("workspaceSplit.dockedInspector")
                }
            }
            .onAppear {
                updateLayoutMetrics(size: proxy.size)
            }
            .onChange(of: proxy.size) { _, newSize in
                updateLayoutMetrics(size: newSize)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("workspaceSplit.container")
        .sheet(isPresented: sheetPresentedBinding) {
            inspectorPane(isSheet: true)
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
        }
        .onChange(of: inspectorStore.isInspectorOpen) { _, isOpen in
            guard isOpen, isInspectorAllowed else {
                awaitingSidebarCollapseForDock = false
                return
            }
            if WorkspaceSplitLayoutCalculator.shouldAutoCollapseOuterSidebarForDocking(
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
                pairedTerminalStore.disconnectAndWipe()
                diffStore.clearAll()
                fileBrowserStore.clearAll()
                inspectorStore.setLocked(true)
            } else {
                inspectorStore.setLocked(false)
            }
        }
    }

    // MARK: - Resizable Divider

    private func splitDividerHandle(totalWidth: Double) -> some View {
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
            inspectorHeaderBar(isSheet: isSheet)

            Group {
                switch effectiveTab {
                case .info, .diff:
                    embeddedDiffTab
                case .code:
                    embeddedCodeReaderTab
                case .terminal:
                    embeddedPairedTerminalTab
                case .artifacts:
                    embeddedArtifactsTab
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .background(PocketTheme.elevated)
    }

    private func inspectorHeaderBar(isSheet: Bool) -> some View {
        VStack(spacing: 6) {
            HStack(spacing: 8) {
                Label("Inspector", systemImage: "sidebar.right")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PocketTheme.text)
                    .lineLimit(1)

                Spacer(minLength: 4)

                Button {
                    guard AppLockPolicy.allowsWorktreeManagerPresentation(isLocked: appLock.isLocked) else { return }
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    onOpenWorktreeManager(context.hostID, context.cwd)
                } label: {
                    Label("Worktrees", systemImage: "arrow.triangle.branch")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PocketTheme.accent)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(PocketTheme.accent.opacity(0.12), in: Capsule())
                }
                .buttonStyle(.plain)
                .disabled(!AppLockPolicy.allowsWorktreeManagerPresentation(isLocked: appLock.isLocked))
                .accessibilityLabel("Manage Git Worktrees")
                .accessibilityIdentifier("workspaceSplit.worktreesButton")

                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    inspectorStore.closeInspector()
                } label: {
                    Image(systemName: isSheet ? "xmark.circle.fill" : "xmark")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PocketTheme.textDim)
                        .padding(6)
                        .background(PocketTheme.elevated, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Close Inspector")
                .accessibilityIdentifier("workspaceSplit.closeButton")
            }

            Picker(
                "Inspector Tab",
                selection: Binding(
                    get: { effectiveTab },
                    set: { newTab in
                        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                        inspectorStore.selectTab(newTab)
                    }
                )
            ) {
                ForEach(availableTabs) { tab in
                    Label(tab.title, systemImage: tab.systemImage)
                        .tag(tab)
                }
            }
            .pickerStyle(.segmented)
            .accessibilityIdentifier("workspaceSplit.tabPicker")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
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
                onOpenFileBrowser: { _ in
                    inspectorStore.selectTab(.code)
                },
                isEmbeddedInInspector: true,
                lockedTab: .diff,
                externalRefreshToken: inspectorStore.diffAutoRefreshToken,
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
    private var embeddedPairedTerminalTab: some View {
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
                        onOpenWebRoute(route, .terminal)
                    },
                    onOpenDiffViewer: { _ in
                        inspectorStore.selectTab(.diff)
                    },
                    onOpenFileBrowser: { _ in
                        inspectorStore.selectTab(.code)
                    },
                    onOpenMacroEditor: onOpenMacroEditor,
                    onShowToast: onShowToast,
                    onSessionStopped: {
                        pairedTerminalStore.disconnectAndWipe()
                        inspectorStore.clearPairedTerminal()
                        Task {
                            await homeStore.refresh(for: profile)
                        }
                    },
                    isEmbeddedInInspector: true
                )
                .id("inspector-pty-\(binding.sessionID)")
            }
            .accessibilityIdentifier("workspaceSplit.pairedTerminal")
        } else {
            pairedTerminalLauncherView
        }
    }

    private var pairedTerminalLauncherView: some View {
        VStack(spacing: 14) {
            Image(systemName: "terminal")
                .font(.system(size: 32, weight: .semibold))
                .foregroundStyle(PocketTheme.accent)

            VStack(spacing: 4) {
                Text("Paired PTY Terminal")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PocketTheme.text)
                if let cwd = context.cwd, !cwd.isEmpty {
                    Text(cwd)
                        .font(.caption2.monospaced())
                        .foregroundStyle(PocketTheme.textDim)
                        .lineLimit(2)
                        .truncationMode(.middle)
                        .multilineTextAlignment(.center)
                } else {
                    Text("No workspace directory attached to this session.")
                        .font(.caption)
                        .foregroundStyle(PocketTheme.textDim)
                }
            }

            if let err = inspectorStore.pairedTerminalError {
                Text(err)
                    .font(.caption)
                    .foregroundStyle(PocketTheme.danger)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 16)
            }

            if !matchingWorkspaceShells.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Attach Running Shell")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(PocketTheme.textDim)
                    ForEach(matchingWorkspaceShells.prefix(4)) { shell in
                        Button {
                            HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                            bindShell(shell)
                        } label: {
                            HStack(spacing: 8) {
                                Circle()
                                    .fill(PocketTheme.ok)
                                    .frame(width: 7, height: 7)
                                Text(shell.title)
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(PocketTheme.text)
                                    .lineLimit(1)
                                Spacer()
                                Image(systemName: "arrow.right.circle.fill")
                                    .foregroundStyle(PocketTheme.accent)
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 8)
                            .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 8))
                        }
                        .buttonStyle(.plain)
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
                    } else {
                        Label("Start Shell in Workspace", systemImage: "plus.circle.fill")
                            .font(.subheadline.weight(.semibold))
                    }
                }
                .buttonStyle(.borderedProminent)
                .tint(PocketTheme.accent)
                .disabled(inspectorStore.isStartingPairedTerminal || appLock.isLocked)
                .accessibilityIdentifier("workspaceSplit.startPairedShellButton")
            }
        }
        .padding(20)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(PocketTheme.elevated)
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
                onAskAgent: onAskAgent,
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
                .foregroundStyle(PocketTheme.textDim)
            Text(title)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(PocketTheme.text)
            Text(detail)
                .font(.caption)
                .foregroundStyle(PocketTheme.textDim)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 24)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(PocketTheme.elevated)
    }

    // MARK: - Helpers

    private func updateLayoutMetrics(size: CGSize) {
        containerSize = size
        let deviceClass = WorkspaceDeviceClass.resolve(
            isPad: isPad,
            isMac: false,
            containerWidth: Double(size.width),
            containerHeight: Double(size.height)
        )
        inspectorStore.updateDeviceClass(deviceClass)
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
#endif
