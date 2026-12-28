#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - Sheet Presentation Mode

/// Identifies whether `MacNativeBrowserView` opens straight into a live shared Chromium
/// session or into the scope picker (`GET [/h/<hostId>]/api/browsers`) to pick/start one.
public enum MacBrowserSheetPresentation: Identifiable, Equatable, Sendable {
    case viewer(NativeBrowserOpenRequest)
    case picker(hostID: String?, hostLabel: String?)

    public var id: String {
        switch self {
        case .viewer(let req):
            return "viewer:\(req.id)"
        case .picker(let hostID, _):
            return "picker:\(hostID ?? "local")"
        }
    }

    public var hostID: String? {
        switch self {
        case .viewer(let req): return req.hostID
        case .picker(let hostID, _): return hostID
        }
    }
}

// MARK: - Native macOS 60 fps Shared Browser Live Viewer & Human-Help Handoff (`PA-424`)

/// Native macOS 14+ 60 fps Shared Browser Live Viewer & Human-Help Handoff (`PA-424`).
///
/// Mirrors iOS Batch 8B (`PA-400` `NativeBrowserView`) for desktop macOS with AppKit
/// mouse hover/click/drag, scroll wheel, keyboard/IME, clipboard forwarding, tab strip,
/// omnibox URL bar, Human-Help Handoff (take/release control with explicit confirmation),
/// and 1-click Full Web fallback.
///
/// Security, privacy & anti-bypass invariants:
/// - **Strictly memory-only frames**: decoded JPEG frames stay strictly in RAM inside
///   `NativeBrowserStore` and `MacBrowserSurfaceNSView`'s `CALayer`, never persisted to
///   disk or logged.
/// - **Immediate teardown & wipe**: disconnects WebSocket and wipes all frame/URL/tab/
///   clipboard state on dismiss, App Lock, logout, server switch, or server deletion.
/// - **Explicit human action only**: denies input while locked; never auto-approves,
///   never auto-clicks, and uses zero timers to grant or release control.
public struct MacNativeBrowserView: View {
    @Environment(\.displayScale) private var displayScale

    @ObservedObject var appState: MacAppState
    @ObservedObject var browserStore: NativeBrowserStore

    public let profile: ServerProfile
    public let initialPresentation: MacBrowserSheetPresentation
    public let onOpenFullWebView: (String) -> Void
    public let onOpenInNewWindow: (String) -> Void
    public let onHelpResolved: ((String, NativeBrowserHelpOutcome) -> Void)?
    public let onDismiss: () -> Void

    @State private var activeRequest: NativeBrowserOpenRequest?
    @State private var pickerHostID: String?
    @State private var pickerHostLabel: String?
    @State private var startingBrowserID: String?
    @State private var urlDraft: String = ""
    @State private var isEditingURL: Bool = false
    @State private var isInputCaptured: Bool = false
    @State private var focusCanvasToken: Int = 0
    @State private var releaseCanvasToken: Int = 0
    @State private var viewportSize: CGSize = CGSize(width: 1024, height: 640)
    @State private var pendingHandoffConfirmation: MacBrowserHandoffConfirmation?
    @State private var handoffCompletedMessage: String?
    @State private var showingStopConfirm: Bool = false
    @State private var dialogPromptDraft: String = ""
    @State private var clipboardStatusMessage: String?
    @State private var clipboardNoticeDismissTask: Task<Void, Never>?
    @FocusState private var isURLFieldFocused: Bool

    public init(
        appState: MacAppState,
        browserStore: NativeBrowserStore,
        profile: ServerProfile,
        initialPresentation: MacBrowserSheetPresentation,
        onOpenFullWebView: @escaping (String) -> Void,
        onOpenInNewWindow: @escaping (String) -> Void = { _ in },
        onHelpResolved: ((String, NativeBrowserHelpOutcome) -> Void)? = nil,
        onDismiss: @escaping () -> Void
    ) {
        self.appState = appState
        self.browserStore = browserStore
        self.profile = profile
        self.initialPresentation = initialPresentation
        self.onOpenFullWebView = onOpenFullWebView
        self.onOpenInNewWindow = onOpenInNewWindow
        self.onHelpResolved = onHelpResolved
        self.onDismiss = onDismiss
        switch initialPresentation {
        case .viewer(let req):
            _activeRequest = State(initialValue: req)
            _pickerHostID = State(initialValue: req.hostID)
            _pickerHostLabel = State(initialValue: req.hostLabel)
        case .picker(let hostID, let hostLabel):
            _activeRequest = State(initialValue: nil)
            _pickerHostID = State(initialValue: hostID)
            _pickerHostLabel = State(initialValue: hostLabel)
        }
    }

    private var effectiveHostID: String? {
        activeRequest?.hostID ?? pickerHostID
    }

    private var effectiveHostLabel: String? {
        activeRequest?.hostLabel ?? pickerHostLabel
    }

    private var resolvedColorBadge: HostColorBadgeInfo? {
        HostColorTagResolver.resolveBadge(
            for: profile,
            hostID: effectiveHostID,
            hostLabel: effectiveHostLabel
        )
    }

    private var fullWebRoute: String {
        if let activeRequest {
            return activeRequest.fullWebHashRoute
        }
        return MacBrowserPolicy.browsersListHash(hostID: effectiveHostID)
    }

    public var body: some View {
        applyAlertsAndLifecycle(to: rootContent)
            .frame(minWidth: 920, idealWidth: 1160, minHeight: 600, idealHeight: 760)
            .background(Color(nsColor: .windowBackgroundColor))
            .accessibilityIdentifier("macNativeBrowser.root")
    }

    @ViewBuilder
    private var rootContent: some View {
        VStack(spacing: 0) {
            if appState.isLocked {
                lockedPlaceholderView
            } else if let request = activeRequest {
                viewerHeaderBar(for: request)
                Divider()
                if let primaryHelp = browserStore.primaryHelpRequest {
                    helpHandoffBar(primaryHelp)
                    Divider()
                } else if let handoffCompletedMessage {
                    handoffCompletedBanner(handoffCompletedMessage)
                    Divider()
                }
                if !browserStore.tabs.isEmpty || browserStore.connectionState == .connected {
                    tabStrip
                    Divider()
                }
                navigationToolbar(for: request)
                Divider()
                noticesStrip(for: request)
                viewportCanvas(for: request)
            } else {
                pickerContentView
            }
        }
    }

    @ViewBuilder
    private func applyAlertsAndLifecycle<Content: View>(to content: Content) -> some View {
        content
            .onAppear {
                handleAppear()
            }
            .onDisappear {
                teardownAndWipe()
            }
            .onChange(of: appState.isLocked) { _, locked in
                if locked {
                    teardownAndWipe()
                    browserStore.setLocked(true)
                    onDismiss()
                }
            }
            .onChange(of: appState.memoryWipeSequence) { _, _ in
                teardownAndWipe()
                if appState.isLocked {
                    onDismiss()
                }
            }
            .onChange(of: appState.authLogoutSequence) { _, _ in
                teardownAndWipe()
                onDismiss()
            }
            .onChange(of: profile.id) { _, _ in
                teardownAndWipe()
                onDismiss()
            }
            .onChange(of: browserStore.currentURL) { _, newURL in
                if !isEditingURL && !isURLFieldFocused {
                    urlDraft = newURL
                }
            }
            .onChange(of: browserStore.activeDialog) { _, dialog in
                dialogPromptDraft = dialog?.defaultPrompt ?? ""
            }
            .onChange(of: browserStore.lastClipboardText) { _, copied in
                handleIncomingClipboardText(copied)
            }
            .onChange(of: browserStore.requiresWebLogin) { _, needsLogin in
                if needsLogin {
                    let fallbackRoute = fullWebRoute
                    teardownAndWipe()
                    onOpenFullWebView(fallbackRoute)
                }
            }
            .confirmationDialog(
                "Stop Shared Browser?",
                isPresented: Binding(
                    get: { showingStopConfirm && !appState.isLocked },
                    set: { showingStopConfirm = $0 }
                ),
                titleVisibility: .visible
            ) {
                Button("Stop Browser", role: .destructive) {
                    Task { @MainActor in
                        let stopped = await browserStore.stopActiveBrowser(explicitUserAction: true)
                        if stopped {
                            teardownAndWipe()
                            onDismiss()
                        }
                    }
                }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("Stops the shared headless Chromium instance. Saved cookies and logins remain in its persistent profile.")
            }
            .alert(
                pendingHandoffConfirmation?.alertTitle ?? "Confirm Browser Handoff",
                isPresented: Binding(
                    get: { pendingHandoffConfirmation != nil && !appState.isLocked },
                    set: { presented in
                        if !presented {
                            pendingHandoffConfirmation = nil
                        }
                    }
                )
            ) {
                if let confirmation = pendingHandoffConfirmation {
                    Button(
                        confirmation.confirmButtonTitle,
                        role: confirmation.outcome == .cancel ? .destructive : nil
                    ) {
                        let target = confirmation
                        pendingHandoffConfirmation = nil
                        executeConfirmedHandoff(target)
                    }
                }
                Button("Keep Controlling", role: .cancel) {
                    pendingHandoffConfirmation = nil
                }
            } message: {
                Text(pendingHandoffConfirmation?.alertMessage ?? "")
            }
            .alert(
                "The page says",
                isPresented: Binding(
                    get: { browserStore.activeDialog != nil && !appState.isLocked },
                    // Do NOT call `answerDialog(accept: false)` inside `set`: SwiftUI invokes
                    // `isPresented.set(false)` before running the "OK" button action.
                    set: { _ in }
                )
            ) {
                if browserStore.activeDialog?.dialogType == .prompt {
                    TextField("Response", text: $dialogPromptDraft)
                }
                if browserStore.activeDialog?.dialogType != .alert {
                    Button("Cancel", role: .cancel) {
                        browserStore.answerDialog(accept: false, explicitUserAction: true)
                    }
                }
                Button("OK") {
                    browserStore.answerDialog(
                        accept: true,
                        promptText: dialogPromptDraft,
                        explicitUserAction: true
                    )
                }
            } message: {
                Text(browserStore.activeDialog?.message ?? "")
            }
    }

    // MARK: - Lifecycle Helpers

    private func handleAppear() {
        guard AppLockPolicy.allowsNativeBrowserPresentation(isLocked: appState.isLocked) else {
            browserStore.setLocked(true)
            onDismiss()
            return
        }
        browserStore.onHelpResolved = { helpID, outcome in
            onHelpResolved?(helpID, outcome)
        }
        if let req = activeRequest {
            connectViewer(for: req)
        } else {
            Task { @MainActor in
                await browserStore.refreshBrowserList(profile: profile, hostID: pickerHostID)
            }
        }
    }

    private func connectViewer(for request: NativeBrowserOpenRequest) {
        guard AppLockPolicy.allowsNativeBrowserPresentation(isLocked: appState.isLocked) else {
            browserStore.setLocked(true)
            onDismiss()
            return
        }
        handoffCompletedMessage = nil
        pendingHandoffConfirmation = nil
        urlDraft = ""
        isEditingURL = false
        isURLFieldFocused = false
        let initialSize = NativeBrowserSize(
            width: max(Double(NativeBrowserProtocolConstants.minViewportDimension), Double(viewportSize.width)),
            height: max(Double(NativeBrowserProtocolConstants.minViewportDimension), Double(viewportSize.height))
        )
        browserStore.connect(
            profile: profile,
            request: request,
            viewportSize: initialSize,
            deviceScaleFactor: Double(displayScale),
            isMobile: false
        )
        focusCanvasToken &+= 1
    }

    private func switchToPicker() {
        guard !appState.isLocked else { return }
        let host = effectiveHostID
        let label = effectiveHostLabel
        browserStore.disconnectAndWipe()
        clearTransientState()
        pickerHostID = host
        pickerHostLabel = label
        activeRequest = nil
        Task { @MainActor in
            await browserStore.refreshBrowserList(profile: profile, hostID: host)
        }
    }

    private func teardownAndWipe() {
        clearTransientState()
        browserStore.disconnectAndWipe()
    }

    private func clearTransientState() {
        clipboardNoticeDismissTask?.cancel()
        clipboardNoticeDismissTask = nil
        clipboardStatusMessage = nil
        pendingHandoffConfirmation = nil
        showingStopConfirm = false
        isEditingURL = false
        isURLFieldFocused = false
        isInputCaptured = false
        urlDraft = ""
        dialogPromptDraft = ""
        handoffCompletedMessage = nil
        startingBrowserID = nil
    }

    private func executeConfirmedHandoff(_ confirmation: MacBrowserHandoffConfirmation) {
        guard !appState.isLocked,
              AppLockPolicy.allowsNativeBrowserHelpResolution(isLocked: appState.isLocked) else {
            return
        }
        releaseCanvasToken &+= 1
        Task { @MainActor in
            let outcome = await browserStore.resolveHelp(
                helpID: confirmation.help.helpId,
                outcome: confirmation.outcome,
                explicitUserAction: true
            )
            if case .resolved = outcome {
                handoffCompletedMessage = confirmation.outcome == .done
                    ? "Handed control back to \(confirmation.help.chatTitle). You can close the viewer now."
                    : "Cancelled browser handoff for \(confirmation.help.chatTitle)."
            }
        }
    }

    private func handleIncomingClipboardText(_ copied: String?) {
        clipboardNoticeDismissTask?.cancel()
        clipboardNoticeDismissTask = nil
        guard let copied, !appState.isLocked else {
            clipboardStatusMessage = nil
            return
        }
        if copied.isEmpty {
            clipboardStatusMessage = "Nothing selected to copy."
        } else {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(copied, forType: .string)
            clipboardStatusMessage = browserStore.lastClipboardTruncated
                ? "Copied selection to clipboard (100 KB limit)."
                : "Copied selection to clipboard."
        }
        // Clear clipboard text from store RAM shortly after writing to NSPasteboard
        // so copied secrets never linger in memory.
        clipboardNoticeDismissTask = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(2400))
            guard !Task.isCancelled else { return }
            browserStore.clearClipboardFeedback()
            clipboardStatusMessage = nil
        }
    }

    private func pasteFromSystemClipboard() {
        guard !appState.isLocked,
              let text = MacBrowserInputMapper.sanitizePasteText(
                  NSPasteboard.general.string(forType: .string),
                  isLocked: appState.isLocked
              ) else {
            return
        }
        browserStore.sendInsertText(text, explicitUserAction: true)
    }

    private func handleLocalBrowserCommand(_ command: MacBrowserLocalCommand) {
        guard !appState.isLocked else { return }
        switch command {
        case .focusURLBar:
            releaseCanvasToken &+= 1
            urlDraft = browserStore.currentURL
            isEditingURL = true
            isURLFieldFocused = true
        case .reload:
            browserStore.reload(explicitUserAction: true)
        case .goBack:
            browserStore.goBack(explicitUserAction: true)
        case .goForward:
            browserStore.goForward(explicitUserAction: true)
        case .newTab:
            browserStore.newTab(explicitUserAction: true)
        case .zoomIn:
            stepZoom(by: 0.25)
        case .zoomOut:
            stepZoom(by: -0.25)
        case .zoomReset:
            browserStore.resetZoomAndPan()
        }
    }

    private func stepZoom(by delta: Double) {
        let vp = NativeBrowserSize(width: Double(viewportSize.width), height: Double(viewportSize.height))
        let next = NativeBrowserCoordinateTransform.clampZoom(browserStore.zoomScale + delta)
        browserStore.applyZoomAndPan(scale: next, pan: browserStore.panOffset, viewportSize: vp)
    }

    // MARK: - Viewer Header Bar

    private func viewerHeaderBar(for request: NativeBrowserOpenRequest) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "globe")
                .font(.title3)
                .foregroundStyle(browserStore.hasActiveHelpRequest ? Color.orange : Color.accentColor)

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(browserStore.displayLabel)
                        .font(.headline)
                        .lineLimit(1)
                    if let badge = resolvedColorBadge {
                        MacHostColorBadgePill(badge: badge, compact: true)
                            .accessibilityIdentifier("macNativeBrowser.hostColorBadge")
                    }
                    connectionPill
                    controlStatusPill
                }
                if !browserStore.pageTitle.isEmpty {
                    Text(browserStore.pageTitle)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }

            Spacer(minLength: 8)

            // Zoom controls (100%–500%)
            HStack(spacing: 2) {
                Button {
                    stepZoom(by: -0.25)
                } label: {
                    Image(systemName: "minus.magnifyingglass")
                        .font(.caption)
                }
                .buttonStyle(.borderless)
                .disabled(browserStore.zoomScale <= NativeBrowserProtocolConstants.minZoomScale + 0.01)
                .help("Zoom Out (⌘-)")

                Button {
                    browserStore.resetZoomAndPan()
                } label: {
                    Text("\(Int((browserStore.zoomScale * 100).rounded()))%")
                        .font(.caption2.monospacedDigit().weight(.medium))
                        .frame(minWidth: 36)
                }
                .buttonStyle(.borderless)
                .disabled(browserStore.zoomScale <= NativeBrowserProtocolConstants.minZoomScale + 0.01)
                .help("Reset Zoom (⌘0)")

                Button {
                    stepZoom(by: 0.25)
                } label: {
                    Image(systemName: "plus.magnifyingglass")
                        .font(.caption)
                }
                .buttonStyle(.borderless)
                .disabled(browserStore.zoomScale >= NativeBrowserProtocolConstants.maxZoomScale - 0.01)
                .help("Zoom In (⌘+)")
            }
            .padding(.horizontal, 6)
            .padding(.vertical, 3)
            .background(Color(nsColor: .controlBackgroundColor), in: Capsule())

            Button {
                switchToPicker()
            } label: {
                Label("All Browsers", systemImage: "square.grid.2x2")
                    .font(.caption.weight(.medium))
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(appState.isLocked)
            .help("Switch or launch another shared Chromium scope")
            .accessibilityIdentifier("macNativeBrowser.allBrowsersButton")

            Button {
                teardownAndWipe()
                onOpenFullWebView(request.fullWebHashRoute)
            } label: {
                Label("Full Web", systemImage: "safari")
                    .font(.caption.weight(.semibold))
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(appState.isLocked)
            .help("Fall back to the web browser viewer in WKWebView")
            .accessibilityIdentifier("macNativeBrowser.fullWebButton")

            Menu {
                Button {
                    browserStore.newTab(explicitUserAction: true)
                } label: {
                    Label("New Tab (⌘T)", systemImage: "plus.rectangle.on.rectangle")
                }
                .disabled(browserStore.connectionState != .connected)

                Button {
                    browserStore.sendCopy(explicitUserAction: true)
                } label: {
                    Label("Copy Selected Text (⌘C)", systemImage: "doc.on.doc")
                }
                .disabled(browserStore.connectionState != .connected)

                Button {
                    pasteFromSystemClipboard()
                } label: {
                    Label("Paste into Page (⌘V)", systemImage: "doc.on.clipboard")
                }
                .disabled(browserStore.connectionState != .connected)

                Divider()

                Button {
                    let route = request.fullWebHashRoute
                    teardownAndWipe()
                    onOpenInNewWindow(route)
                } label: {
                    Label("Open in New Web Window", systemImage: "rectangle.badge.plus")
                }

                Divider()

                Button(role: .destructive) {
                    showingStopConfirm = true
                } label: {
                    Label("Stop Browser…", systemImage: "stop.circle")
                }
                .disabled(browserStore.hasActiveHelpRequest || browserStore.isStoppingBrowser)
            } label: {
                Image(systemName: "ellipsis.circle")
                    .font(.body)
            }
            .menuStyle(.borderlessButton)
            .fixedSize()
            .accessibilityLabel("Browser Options")
            .accessibilityIdentifier("macNativeBrowser.moreMenu")

            Button("Done") {
                teardownAndWipe()
                onDismiss()
            }
            .controlSize(.regular)
            .accessibilityIdentifier("macNativeBrowser.doneButton")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
    }

    private var connectionPill: some View {
        HStack(spacing: 4) {
            Circle()
                .fill(connectionDotColor)
                .frame(width: 6, height: 6)
            Text(browserStore.connectionState.displayLabel)
                .font(.caption2.weight(.semibold))
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 2)
        .background(connectionDotColor.opacity(0.14), in: Capsule())
        .foregroundStyle(connectionDotColor)
    }

    private var controlStatusPill: some View {
        Group {
            if isInputCaptured {
                Label("Control Active", systemImage: "cursorarrow.click.2")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.green)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(Color.green.opacity(0.14), in: Capsule())
            } else if browserStore.connectionState == .connected {
                Button {
                    isURLFieldFocused = false
                    focusCanvasToken &+= 1
                } label: {
                    Label("Take Control", systemImage: "hand.point.up.left")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(Color.accentColor)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(Color.accentColor.opacity(0.14), in: Capsule())
                }
                .buttonStyle(.plain)
                .help("Focus the live Chromium canvas to send mouse and keyboard input")
                .accessibilityIdentifier("macNativeBrowser.takeControlButton")
            }
        }
    }

    private var connectionDotColor: Color {
        switch browserStore.connectionState {
        case .connected: return .green
        case .connecting, .reconnecting: return .orange
        case .disconnected, .closed: return .red
        }
    }

    // MARK: - Human-Help Handoff Bar

    private func helpHandoffBar(_ help: NativeBrowserHelpPending) -> some View {
        HStack(spacing: 12) {
            Image(systemName: "person.badge.shield.checkmark.fill")
                .font(.title3)
                .foregroundStyle(.orange)

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text("\(help.chatTitle) needs you here")
                        .font(.subheadline.weight(.bold))
                    if browserStore.pendingHelp.count > 1 {
                        Text("+\(browserStore.pendingHelp.count - 1) more")
                            .font(.caption2.weight(.semibold))
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1)
                            .background(Color.orange.opacity(0.20), in: Capsule())
                    }
                }
                Text(help.reason)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }

            Spacer(minLength: 8)

            if !isInputCaptured {
                Button {
                    isURLFieldFocused = false
                    focusCanvasToken &+= 1
                } label: {
                    Label("Take Control", systemImage: "cursorarrow.click.2")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(appState.isLocked || browserStore.connectionState != .connected)
                .accessibilityIdentifier("macNativeBrowser.helpTakeControlButton")
            }

            Button {
                pendingHandoffConfirmation = MacBrowserHandoffConfirmation(help: help, outcome: .done)
            } label: {
                HStack(spacing: 5) {
                    if browserStore.isResolvingHelp {
                        ProgressView().controlSize(.mini)
                    } else {
                        Image(systemName: "checkmark.circle.fill")
                    }
                    Text("Done — Hand Back to Agent")
                        .font(.caption.weight(.bold))
                }
            }
            .buttonStyle(.borderedProminent)
            .tint(.green)
            .controlSize(.regular)
            .disabled(browserStore.isResolvingHelp || appState.isLocked)
            .accessibilityIdentifier("macNativeBrowser.handBackButton")

            Button("Cancel Help") {
                pendingHandoffConfirmation = MacBrowserHandoffConfirmation(help: help, outcome: .cancel)
            }
            .buttonStyle(.bordered)
            .controlSize(.regular)
            .disabled(browserStore.isResolvingHelp || appState.isLocked)
            .accessibilityIdentifier("macNativeBrowser.cancelHelpButton")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
        .background(Color.orange.opacity(0.12))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("macNativeBrowser.helpBanner")
    }

    private func handoffCompletedBanner(_ message: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "checkmark.seal.fill")
                .foregroundStyle(.green)
            Text(message)
                .font(.caption.weight(.medium))
            Spacer()
            Button("Close Viewer") {
                teardownAndWipe()
                onDismiss()
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.small)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(Color.green.opacity(0.12))
        .accessibilityIdentifier("macNativeBrowser.handoffDoneBanner")
    }

    // MARK: - Tab Strip

    private var tabStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(browserStore.tabs) { tab in
                    HStack(spacing: 6) {
                        Button {
                            browserStore.selectTab(tab.id, explicitUserAction: true)
                            focusCanvasToken &+= 1
                        } label: {
                            HStack(spacing: 5) {
                                Image(systemName: tab.selected ? "globe.americas.fill" : "globe")
                                    .font(.caption2)
                                Text(tab.title.isEmpty ? (tab.url.isEmpty ? "New Tab" : tab.url) : tab.title)
                                    .font(.caption.weight(tab.selected ? .semibold : .regular))
                                    .lineLimit(1)
                                    .frame(maxWidth: 180, alignment: .leading)
                            }
                            .foregroundStyle(tab.selected ? Color.white : Color.primary)
                        }
                        .buttonStyle(.plain)

                        if browserStore.tabs.count > 1 {
                            Button {
                                browserStore.closeTab(tab.id, explicitUserAction: true)
                            } label: {
                                Image(systemName: "xmark")
                                    .font(.system(size: 9, weight: .bold))
                                    .foregroundStyle(tab.selected ? Color.white.opacity(0.85) : Color.secondary)
                            }
                            .buttonStyle(.plain)
                            .help("Close Tab")
                        }
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(
                        tab.selected ? Color.accentColor : Color(nsColor: .controlBackgroundColor),
                        in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .stroke(tab.selected ? Color.clear : Color(nsColor: .separatorColor), lineWidth: 0.75)
                    )
                }

                Button {
                    browserStore.newTab(explicitUserAction: true)
                    focusCanvasToken &+= 1
                } label: {
                    Image(systemName: "plus")
                        .font(.caption.weight(.bold))
                        .frame(width: 24, height: 24)
                        .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
                .buttonStyle(.plain)
                .disabled(browserStore.connectionState != .connected)
                .help("New Tab (⌘T)")
                .accessibilityLabel("New Browser Tab")
                .accessibilityIdentifier("macNativeBrowser.newTabButton")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
        }
        .background(Color(nsColor: .controlBackgroundColor).opacity(0.45))
        .accessibilityIdentifier("macNativeBrowser.tabStrip")
    }

    // MARK: - Navigation & URL Omnibox Toolbar

    private func navigationToolbar(for request: NativeBrowserOpenRequest) -> some View {
        HStack(spacing: 8) {
            Button {
                browserStore.goBack(explicitUserAction: true)
            } label: {
                Image(systemName: "chevron.left")
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(browserStore.connectionState != .connected)
            .help("Back (⌘[)")
            .accessibilityLabel("Back")
            .accessibilityIdentifier("macNativeBrowser.backButton")

            Button {
                browserStore.goForward(explicitUserAction: true)
            } label: {
                Image(systemName: "chevron.right")
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(browserStore.connectionState != .connected)
            .help("Forward (⌘])")
            .accessibilityLabel("Forward")
            .accessibilityIdentifier("macNativeBrowser.forwardButton")

            Button {
                browserStore.reload(explicitUserAction: true)
            } label: {
                Image(systemName: "arrow.clockwise")
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(browserStore.connectionState != .connected)
            .help("Reload (⌘R)")
            .accessibilityLabel("Reload")
            .accessibilityIdentifier("macNativeBrowser.reloadButton")

            HStack(spacing: 6) {
                Image(systemName: browserStore.currentURL.hasPrefix("https://") ? "lock.fill" : "globe")
                    .font(.caption2)
                    .foregroundStyle(browserStore.currentURL.hasPrefix("https://") ? .green : .secondary)

                TextField("Search or enter https:// URL (⌘L)", text: $urlDraft, onEditingChanged: { editing in
                    isEditingURL = editing
                    if editing {
                        releaseCanvasToken &+= 1
                    }
                })
                .textFieldStyle(.plain)
                .font(.caption.monospaced())
                .focused($isURLFieldFocused)
                .onSubmit {
                    isURLFieldFocused = false
                    isEditingURL = false
                    _ = browserStore.navigate(rawInput: urlDraft, explicitUserAction: true)
                    focusCanvasToken &+= 1
                }
                .onExitCommand {
                    urlDraft = browserStore.currentURL
                    isURLFieldFocused = false
                    isEditingURL = false
                    focusCanvasToken &+= 1
                }
                .accessibilityIdentifier("macNativeBrowser.urlField")

                if isEditingURL && !urlDraft.isEmpty {
                    Button {
                        urlDraft = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .stroke(isURLFieldFocused ? Color.accentColor : Color(nsColor: .separatorColor), lineWidth: isURLFieldFocused ? 1.5 : 0.75)
            )

            Button {
                browserStore.sendCopy(explicitUserAction: true)
            } label: {
                Image(systemName: "doc.on.doc")
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(browserStore.connectionState != .connected)
            .help("Copy selected text from remote page (⌘C)")
            .accessibilityLabel("Copy Selected Text")

            Button {
                pasteFromSystemClipboard()
            } label: {
                Image(systemName: "doc.on.clipboard")
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(browserStore.connectionState != .connected)
            .help("Paste local clipboard text into remote page (⌘V)")
            .accessibilityLabel("Paste Clipboard")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .background(Color(nsColor: .windowBackgroundColor))
    }

    // MARK: - Status & Disclosure Notices

    @ViewBuilder
    private func noticesStrip(for request: NativeBrowserOpenRequest) -> some View {
        if browserStore.sandboxAvailable == false {
            HStack(spacing: 6) {
                Image(systemName: "info.circle")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                Text("Renderer sandbox is off on this host (as with playwright-cli).")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                Spacer()
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 4)
            .background(Color(nsColor: .controlBackgroundColor))
        }

        if browserStore.agentControlActive || browserStore.agentActivityNotice {
            HStack(spacing: 8) {
                ProgressView().controlSize(.mini)
                Text(
                    browserStore.agentControlActive
                        ? "The agent is controlling this browser\(browserStore.agentControlTool.map { " (\($0))" } ?? "")."
                        : "The agent is also controlling this browser."
                )
                .font(.caption.weight(.medium))
                .foregroundStyle(Color.accentColor)
                Spacer()
                if !isInputCaptured {
                    Button("Take Control") {
                        isURLFieldFocused = false
                        focusCanvasToken &+= 1
                    }
                    .controlSize(.mini)
                    .buttonStyle(.bordered)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 5)
            .background(Color.accentColor.opacity(0.08))
        }

        if let clipboardStatusMessage {
            HStack(spacing: 8) {
                Image(systemName: "doc.on.clipboard.fill")
                    .font(.caption)
                    .foregroundStyle(.green)
                Text(clipboardStatusMessage)
                    .font(.caption)
                Spacer()
                Button {
                    self.clipboardStatusMessage = nil
                    browserStore.clearClipboardFeedback()
                } label: {
                    Image(systemName: "xmark")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 5)
            .background(Color(nsColor: .controlBackgroundColor))
        }

        if let error = browserStore.errorMessage {
            HStack(spacing: 8) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.caption)
                    .foregroundStyle(.red)
                Text(error)
                    .font(.caption)
                    .lineLimit(2)
                Spacer()
                if browserStore.fatalError == nil {
                    Button("Retry") {
                        browserStore.reconnectNow()
                    }
                    .controlSize(.mini)
                    .buttonStyle(.bordered)
                }
                Button("Full Web") {
                    teardownAndWipe()
                    onOpenFullWebView(request.fullWebHashRoute)
                }
                .controlSize(.mini)
                .buttonStyle(.borderedProminent)
                Button {
                    browserStore.dismissErrorBanner()
                } label: {
                    Image(systemName: "xmark")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 6)
            .background(Color.red.opacity(0.10))
            .accessibilityIdentifier("macNativeBrowser.errorBanner")
        }
    }

    // MARK: - 60 fps Live Frame Canvas

    private func viewportCanvas(for request: NativeBrowserOpenRequest) -> some View {
        GeometryReader { proxy in
            ZStack {
                Color(red: 0x10 / 255.0, green: 0x13 / 255.0, blue: 0x18 / 255.0)

                MacBrowserSurfaceRepresentable(
                    frame: appState.isLocked ? nil : browserStore.currentFrame,
                    zoomScale: browserStore.zoomScale,
                    panOffset: browserStore.panOffset,
                    isLocked: appState.isLocked,
                    focusRequestToken: focusCanvasToken,
                    releaseFocusToken: releaseCanvasToken,
                    isInputCaptured: $isInputCaptured,
                    onMouseEvent: { event, pt, vp, content, btn, clicks, mods in
                        if event == .mousePressed {
                            isURLFieldFocused = false
                            isEditingURL = false
                        }
                        _ = browserStore.sendDesktopMouseEvent(
                            event,
                            at: pt,
                            viewportSize: vp,
                            contentSize: content,
                            button: btn,
                            clickCount: clicks,
                            modifiers: mods,
                            explicitUserAction: true
                        )
                    },
                    onWheel: { pt, dx, dy, vp, content, mods in
                        _ = browserStore.sendDesktopWheel(
                            at: pt,
                            deltaX: dx,
                            deltaY: dy,
                            viewportSize: vp,
                            contentSize: content,
                            modifiers: mods,
                            explicitUserAction: true
                        )
                    },
                    onZoomPanChanged: { scale, pan, vp, content in
                        browserStore.applyZoomAndPan(
                            scale: scale,
                            pan: pan,
                            viewportSize: vp,
                            contentSize: content
                        )
                    },
                    onInsertText: { text in
                        browserStore.sendInsertText(text, explicitUserAction: true)
                    },
                    onKeyPair: { key, code, keyCode, text, mods in
                        browserStore.sendKeyPair(
                            key: key,
                            code: code,
                            keyCode: keyCode,
                            text: text,
                            modifiers: mods,
                            explicitUserAction: true
                        )
                    },
                    onClipboardShortcut: { key, code, keyCode, mods in
                        browserStore.sendClipboardShortcut(
                            key: key,
                            code: code,
                            keyCode: keyCode,
                            modifiers: mods,
                            explicitUserAction: true
                        )
                    },
                    onPasteShortcut: {
                        pasteFromSystemClipboard()
                    },
                    onLocalCommand: { cmd in
                        handleLocalBrowserCommand(cmd)
                    },
                    onVisibilityChanged: { visible in
                        browserStore.setVisible(visible)
                    }
                )
                .accessibilityIdentifier("macNativeBrowser.viewportCanvas")

                if browserStore.currentFrame == nil {
                    VStack(spacing: 12) {
                        if browserStore.connectionState == .closed {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .font(.title)
                                .foregroundStyle(.orange)
                            Text(browserStore.fatalError?.errorDescription ?? "Shared browser unavailable.")
                                .font(.subheadline)
                                .foregroundStyle(.white.opacity(0.9))
                                .multilineTextAlignment(.center)
                                .frame(maxWidth: 420)
                            HStack(spacing: 10) {
                                Button("All Browsers") {
                                    switchToPicker()
                                }
                                .buttonStyle(.bordered)
                                Button("Open Full Web View") {
                                    teardownAndWipe()
                                    onOpenFullWebView(request.fullWebHashRoute)
                                }
                                .buttonStyle(.borderedProminent)
                                .accessibilityIdentifier("macNativeBrowser.fallbackWebButton")
                            }
                        } else {
                            ProgressView()
                                .controlSize(.regular)
                                .tint(.white)
                            Text(
                                browserStore.connectionState == .reconnecting
                                    ? "Reconnecting to shared Chromium…"
                                    : "Connecting to shared Chromium…"
                            )
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(.white.opacity(0.85))
                        }
                    }
                    .padding(24)
                }
            }
            .onAppear {
                updateMeasuredViewport(proxy.size)
            }
            .onChange(of: proxy.size) { _, newSize in
                updateMeasuredViewport(newSize)
            }
        }
    }

    private func updateMeasuredViewport(_ size: CGSize) {
        guard size.width >= CGFloat(NativeBrowserProtocolConstants.minViewportDimension),
              size.height >= CGFloat(NativeBrowserProtocolConstants.minViewportDimension) else {
            return
        }
        viewportSize = size
        browserStore.updateViewport(
            size: NativeBrowserSize(width: Double(size.width), height: Double(size.height)),
            deviceScaleFactor: Double(displayScale),
            isMobile: false
        )
    }

    // MARK: - Scope Picker Mode (`GET [/h/<hostId>]/api/browsers`)

    private var pickerContentView: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Image(systemName: "globe")
                    .font(.title3)
                    .foregroundStyle(Color.accentColor)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text("Shared Browsers")
                            .font(.headline)
                        if let badge = resolvedColorBadge {
                            MacHostColorBadgePill(badge: badge, compact: true)
                        }
                    }
                    Text("Each project folder and Pocket Agent shares one persistent headless Chromium profile.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer()
                Button {
                    Task { @MainActor in
                        await browserStore.refreshBrowserList(profile: profile, hostID: pickerHostID)
                    }
                } label: {
                    if browserStore.isLoadingList {
                        ProgressView().controlSize(.mini)
                    } else {
                        Image(systemName: "arrow.clockwise")
                    }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(browserStore.isLoadingList || appState.isLocked)

                Button {
                    let route = MacBrowserPolicy.browsersListHash(hostID: pickerHostID)
                    teardownAndWipe()
                    onOpenFullWebView(route)
                } label: {
                    Label("Full Web", systemImage: "safari")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)

                Button("Done") {
                    teardownAndWipe()
                    onDismiss()
                }
                .keyboardShortcut(.escape, modifiers: [])
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)

            Divider()

            if let error = browserStore.errorMessage {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(.red)
                    Text(error)
                        .font(.caption)
                    Spacer()
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                .background(Color.red.opacity(0.08))
            }

            if !browserStore.browsersAvailable {
                VStack(spacing: 10) {
                    Image(systemName: "globe.badge.chevron.backward")
                        .font(.system(size: 36))
                        .foregroundStyle(.secondary)
                    Text("Shared Chromium is unavailable on this host")
                        .font(.headline)
                    if let reason = browserStore.unavailableReason, !reason.isEmpty {
                        Text(reason)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                            .frame(maxWidth: 420)
                    }
                    Button("Open Full Web Browsers Page") {
                        let route = MacBrowserPolicy.browsersListHash(hostID: pickerHostID)
                        teardownAndWipe()
                        onOpenFullWebView(route)
                    }
                    .buttonStyle(.borderedProminent)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .padding(24)
            } else if browserStore.isLoadingList && browserStore.availableBrowsers.isEmpty {
                VStack(spacing: 10) {
                    ProgressView()
                    Text("Loading shared Chromium scopes…")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if browserStore.availableBrowsers.isEmpty {
                VStack(spacing: 10) {
                    Image(systemName: "globe")
                        .font(.system(size: 34))
                        .foregroundStyle(.secondary)
                    Text("No shared browsers configured yet")
                        .font(.headline)
                    Text("Add a project folder or Pocket Agent on this host to use its shared Chromium profile.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .padding(24)
            } else {
                let sortedBrowsers = browserStore.availableBrowsers.sorted { lhs, rhs in
                    if lhs.pendingHelp != rhs.pendingHelp { return lhs.pendingHelp > rhs.pendingHelp }
                    if lhs.state.isActive != rhs.state.isActive { return lhs.state.isActive }
                    return lhs.label.localizedCaseInsensitiveCompare(rhs.label) == .orderedAscending
                }
                List {
                    ForEach(sortedBrowsers) { info in
                        browserPickerRow(info)
                    }
                }
                .listStyle(.inset)
            }
        }
        .accessibilityIdentifier("macNativeBrowser.picker")
    }

    private func browserPickerRow(_ info: NativeBrowserInfo) -> some View {
        let isStarting = startingBrowserID == info.id
        return HStack(spacing: 12) {
            Image(systemName: info.kind == .pocket ? "sparkles" : "folder.fill")
                .font(.body)
                .foregroundStyle(info.pendingHelp > 0 ? Color.orange : (info.state.isActive ? Color.green : Color.secondary))
                .frame(width: 24)

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(info.label)
                        .font(.subheadline.weight(.semibold))
                    Text(info.state.displayLabel)
                        .font(.caption2.weight(.semibold))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1)
                        .background(
                            (info.state.isActive ? Color.green : Color.secondary).opacity(0.14),
                            in: Capsule()
                        )
                        .foregroundStyle(info.state.isActive ? Color.green : Color.secondary)
                    if info.pendingHelp > 0 {
                        Text("\(info.pendingHelp) help waiting")
                            .font(.caption2.weight(.bold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1)
                            .background(Color.orange, in: Capsule())
                    }
                }
                HStack(spacing: 6) {
                    Text(info.kind == .pocket ? "Pocket Agent" : "Project Folder")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                    if !info.tabs.isEmpty {
                        Text("· \(info.tabs.count) \(info.tabs.count == 1 ? "tab" : "tabs")")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    if info.hasProfile {
                        Text("· Persistent profile")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                }
            }

            Spacer()

            Button("Full Web") {
                let route = FastPathRouteBuilder.browserHash(browserID: info.id, hostID: pickerHostID)
                teardownAndWipe()
                onOpenFullWebView(route)
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(isStarting || appState.isLocked)

            Button {
                openPickedBrowser(info)
            } label: {
                if isStarting {
                    ProgressView().controlSize(.mini)
                } else {
                    Text(info.pendingHelp > 0 ? "Take Over" : (info.state.isActive ? "Open" : "Start & Open"))
                        .font(.caption.weight(.semibold))
                }
            }
            .buttonStyle(.borderedProminent)
            .tint(info.pendingHelp > 0 ? .orange : .accentColor)
            .controlSize(.small)
            .disabled(isStarting || appState.isLocked)
            .accessibilityIdentifier("macNativeBrowser.picker.open.\(info.id)")
        }
        .padding(.vertical, 4)
    }

    private func openPickedBrowser(_ info: NativeBrowserInfo) {
        guard !appState.isLocked else { return }
        let request = NativeBrowserOpenRequest(
            browserID: info.id,
            hostID: pickerHostID,
            hostLabel: pickerHostLabel,
            label: info.label
        )
        if info.state.isActive {
            activeRequest = request
            connectViewer(for: request)
            return
        }
        startingBrowserID = info.id
        Task { @MainActor in
            let started = await browserStore.startBrowser(
                profile: profile,
                hostID: pickerHostID,
                browserID: info.id
            )
            startingBrowserID = nil
            guard !appState.isLocked, started != nil else { return }
            activeRequest = request
            connectViewer(for: request)
        }
    }

    // MARK: - Locked Placeholder

    private var lockedPlaceholderView: some View {
        VStack(spacing: 12) {
            Image(systemName: "lock.fill")
                .font(.system(size: 32, weight: .semibold))
                .foregroundStyle(.secondary)
            Text("Unlock PocketAgent to view the shared browser.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(24)
    }
}
#endif
