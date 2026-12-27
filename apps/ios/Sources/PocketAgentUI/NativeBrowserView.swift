#if canImport(UIKit)
import PocketAgentCore
import SwiftUI
import UIKit

/// Native 60 fps SwiftUI Shared Browser Live Viewer & Human-Help Handoff (`PA-400`).
///
/// Renders live JPEG screencast frames from the server's shared headless Chromium
/// strictly in memory (zero disk caching, zero logging), with smooth pinch-to-zoom,
/// pan, touch-to-click coordinate mapping, pointer drag / scroll, soft & hardware
/// keyboard forwarding, host safety color badge, and a 1-tap **"Done — Hand Back to Agent"**
/// resolution bar for active `browser_help_request` handoffs.
///
/// Security & anti-bypass invariants:
/// - **Memory-only**: decoded `UIImage` lives only in RAM and is immediately cleared
///   on dismiss, backgrounding while locked, App Lock, logout, or server switch.
/// - **Manual interactions only**: forwards explicit user taps, drags, scrolls,
///   typing, and navigation. Never automates CAPTCHAs, logins, or clicks.
public struct NativeBrowserView: View {
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.displayScale) private var displayScale
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    @ObservedObject public var browserStore: NativeBrowserStore
    @ObservedObject public var appLock: AppLockManager

    public let profile: ServerProfile
    public let request: NativeBrowserOpenRequest
    public let onOpenFullWebView: (String) -> Void
    public let onHelpResolved: ((String, NativeBrowserHelpOutcome) -> Void)?
    public let onDismiss: () -> Void

    @State private var urlDraft: String = ""
    @State private var isEditingURL: Bool = false
    @State private var isKeyboardActive: Bool = false
    @State private var isDragMode: Bool = false
    @State private var viewportSize: CGSize = CGSize(width: 390, height: 560)
    @State private var showingStopConfirm: Bool = false
    @State private var dialogPromptDraft: String = ""
    @State private var handoffBannerMessage: String?
    @FocusState private var isURLFieldFocused: Bool

    public init(
        browserStore: NativeBrowserStore,
        appLock: AppLockManager,
        profile: ServerProfile,
        request: NativeBrowserOpenRequest,
        onOpenFullWebView: @escaping (String) -> Void,
        onHelpResolved: ((String, NativeBrowserHelpOutcome) -> Void)? = nil,
        onDismiss: @escaping () -> Void
    ) {
        self.browserStore = browserStore
        self.appLock = appLock
        self.profile = profile
        self.request = request
        self.onOpenFullWebView = onOpenFullWebView
        self.onHelpResolved = onHelpResolved
        self.onDismiss = onDismiss
    }

    private var resolvedColorBadge: HostColorBadgeInfo? {
        HostColorTagResolver.resolveBadge(
            for: profile,
            hostID: request.hostID,
            hostLabel: request.hostLabel
        )
    }

    private var isPhoneIdiom: Bool {
        UIDevice.current.userInterfaceIdiom == .phone
    }

    public var body: some View {
        VStack(spacing: 0) {
            if appLock.isLocked {
                lockedPlaceholderView
            } else {
                topHeaderBar
                if let primaryHelp = browserStore.primaryHelpRequest {
                    helpHandoffBar(primaryHelp)
                } else if let handoffBannerMessage {
                    handoffCompletedBanner(handoffBannerMessage)
                }
                compactNavigationToolbar
                if browserStore.tabs.count > 1 {
                    tabStrip
                }
                noticesStrip
                viewportContainer
                if isKeyboardActive {
                    keyboardQuickKeysBar
                }
            }
        }
        .background(PocketTheme.background.ignoresSafeArea())
        .preferredColorScheme(.light)
        .accessibilityIdentifier("nativeBrowser.root")
        .onAppear {
            guard AppLockPolicy.allowsNativeBrowserPresentation(isLocked: appLock.isLocked) else {
                browserStore.setLocked(true)
                onDismiss()
                return
            }
            urlDraft = browserStore.currentURL
            browserStore.onHelpResolved = { helpID, outcome in
                onHelpResolved?(helpID, outcome)
            }
            let initialSize = NativeBrowserSize(
                width: max(Double(NativeBrowserProtocolConstants.minViewportDimension), Double(viewportSize.width)),
                height: max(Double(NativeBrowserProtocolConstants.minViewportDimension), Double(viewportSize.height))
            )
            browserStore.connect(
                profile: profile,
                request: request,
                viewportSize: initialSize,
                deviceScaleFactor: Double(displayScale),
                isMobile: isPhoneIdiom
            )
        }
        .onDisappear {
            isKeyboardActive = false
            browserStore.disconnectAndWipe()
        }
        .onChange(of: appLock.isLocked) { _, locked in
            if locked {
                isKeyboardActive = false
                isURLFieldFocused = false
                browserStore.setLocked(true)
                onDismiss()
            }
        }
        .onChange(of: scenePhase) { _, phase in
            switch phase {
            case .background:
                isKeyboardActive = false
                let willLock = appLock.isLocked || AppLockPolicy.shouldLockOnBackground(isEnabled: appLock.isEnabled)
                browserStore.handleSceneBackgrounded(isLocked: willLock)
                if willLock {
                    onDismiss()
                }
            case .active:
                if !appLock.isLocked {
                    browserStore.setVisible(true)
                }
            case .inactive:
                break
            @unknown default:
                break
            }
        }
        .onChange(of: browserStore.currentURL) { _, newURL in
            if !isEditingURL && !isURLFieldFocused {
                urlDraft = newURL
            }
        }
        .onChange(of: browserStore.activeDialog) { _, dialog in
            dialogPromptDraft = dialog?.defaultPrompt ?? ""
        }
        .onChange(of: browserStore.requiresWebLogin) { _, needsLogin in
            if needsLogin {
                onOpenFullWebView(request.fullWebHashRoute)
            }
        }
        .confirmationDialog(
            "Stop Shared Browser?",
            isPresented: Binding(
                get: { showingStopConfirm && !appLock.isLocked },
                set: { showingStopConfirm = $0 }
            ),
            titleVisibility: .visible
        ) {
            Button("Stop Browser", role: .destructive) {
                HapticsManager.shared.trigger(.warning, isLocked: appLock.isLocked)
                Task {
                    let stopped = await browserStore.stopActiveBrowser(explicitUserAction: true)
                    if stopped {
                        onDismiss()
                    }
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Stops the shared headless Chromium instance. Saved cookies and logins remain in its profile.")
        }
        .alert(
            "The page says",
            isPresented: Binding(
                get: { browserStore.activeDialog != nil && !appLock.isLocked },
                // Do NOT call `answerDialog(accept: false)` inside `set`: SwiftUI invokes
                // `isPresented.set(false)` before running the `"OK"` button's action closure,
                // which would prematurely send `dialog-dismiss` when the user tapped OK.
                // Every button below explicitly calls `answerDialog(accept: ...)`, and
                // App Lock / dismiss clears `activeDialog` via `disconnectAndWipe()`.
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

    // MARK: - Top Header Bar

    private var topHeaderBar: some View {
        HStack(spacing: 8) {
            Button {
                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                isKeyboardActive = false
                browserStore.disconnectAndWipe()
                onDismiss()
            } label: {
                Image(systemName: "xmark")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PocketTheme.text)
                    .frame(width: 30, height: 30)
                    .background(PocketTheme.elevated, in: Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Close Shared Browser")
            .accessibilityIdentifier("nativeBrowser.closeButton")

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(browserStore.displayLabel)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PocketTheme.text)
                        .lineLimit(1)
                    if let badge = resolvedColorBadge {
                        HostColorBadgePill(badge: badge, compact: true)
                            .accessibilityIdentifier("nativeBrowser.hostColorBadge")
                    }
                }
                HStack(spacing: 5) {
                    Circle()
                        .fill(connectionDotColor)
                        .frame(width: 6, height: 6)
                    Text(browserStore.connectionState.displayLabel)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(PocketTheme.textDim)
                    if browserStore.zoomScale > 1.02 {
                        Text("· \(Int((browserStore.zoomScale * 100).rounded()))%")
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(PocketTheme.accent)
                    }
                }
            }

            Spacer(minLength: 4)

            if browserStore.zoomScale > 1.02 {
                Button {
                    HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                    browserStore.resetZoomAndPan()
                } label: {
                    Text("1x")
                        .font(.caption2.weight(.bold).monospacedDigit())
                        .foregroundStyle(PocketTheme.accent)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(PocketTheme.accent.opacity(0.12), in: Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Reset Zoom")
                .accessibilityIdentifier("nativeBrowser.resetZoomButton")
            }

            Button {
                HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                isDragMode.toggle()
            } label: {
                HStack(spacing: 3) {
                    Image(systemName: isDragMode ? "hand.draw.fill" : "hand.point.up.left")
                        .font(.caption2.weight(.semibold))
                    Text(isDragMode ? "Drag" : "Scroll")
                        .font(.caption2.weight(.semibold))
                }
                .foregroundStyle(isDragMode ? .white : PocketTheme.text)
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
                .background(isDragMode ? PocketTheme.accent : PocketTheme.elevated, in: Capsule())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(isDragMode ? "Pointer Drag Mode Active" : "Touch Scroll Mode Active")
            .accessibilityIdentifier("nativeBrowser.dragModeToggle")

            Menu {
                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    browserStore.newTab(explicitUserAction: true)
                } label: {
                    Label("New Tab", systemImage: "plus.rectangle.on.rectangle")
                }

                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    browserStore.sendCopy(explicitUserAction: true)
                } label: {
                    Label("Copy Selected Text", systemImage: "doc.on.doc")
                }

                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    if let pasted = UIPasteboard.general.string, !pasted.isEmpty {
                        browserStore.sendInsertText(pasted, explicitUserAction: true)
                    }
                } label: {
                    Label("Paste from Clipboard", systemImage: "doc.on.clipboard")
                }

                Divider()

                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    isKeyboardActive = false
                    browserStore.disconnectAndWipe()
                    onOpenFullWebView(request.fullWebHashRoute)
                } label: {
                    Label("Open Full Web View", systemImage: "safari")
                }

                Button(role: .destructive) {
                    showingStopConfirm = true
                } label: {
                    Label("Stop Browser…", systemImage: "stop.circle")
                }
                .disabled(browserStore.hasActiveHelpRequest || browserStore.isStoppingBrowser)
            } label: {
                Image(systemName: "ellipsis.circle")
                    .font(.body.weight(.semibold))
                    .foregroundStyle(PocketTheme.accent)
                    .frame(width: 30, height: 30)
            }
            .accessibilityLabel("Browser Options")
            .accessibilityIdentifier("nativeBrowser.moreMenu")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(PocketTheme.background)
        .overlay(alignment: .bottom) {
            Rectangle().fill(PocketTheme.border).frame(height: 0.5)
        }
    }

    private var connectionDotColor: Color {
        switch browserStore.connectionState {
        case .connected: return PocketTheme.ok
        case .connecting, .reconnecting: return PocketTheme.warn
        case .disconnected, .closed: return PocketTheme.danger
        }
    }

    // MARK: - Human-Help Handoff Banner ("Done — Hand Back to Agent")

    private func helpHandoffBar(_ help: NativeBrowserHelpPending) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: "person.badge.shield.checkmark.fill")
                    .font(.subheadline)
                    .foregroundStyle(PocketTheme.warn)
                    .padding(.top, 1)
                VStack(alignment: .leading, spacing: 2) {
                    Text("\(help.chatTitle) needs you here")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(PocketTheme.text)
                    Text(help.reason)
                        .font(.caption)
                        .foregroundStyle(PocketTheme.textDim)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 4)
            }

            HStack(spacing: 8) {
                Button {
                    HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                    isKeyboardActive = false
                    Task {
                        let outcome = await browserStore.resolveHelp(
                            helpID: help.helpId,
                            outcome: .done,
                            explicitUserAction: true
                        )
                        if case .resolved = outcome {
                            handoffBannerMessage = "Handed back to \(help.chatTitle). You can close the viewer now."
                        }
                    }
                } label: {
                    HStack(spacing: 5) {
                        if browserStore.isResolvingHelp {
                            ProgressView()
                                .controlSize(.mini)
                                .tint(.white)
                        } else {
                            Image(systemName: "checkmark.circle.fill")
                                .font(.caption.weight(.bold))
                        }
                        Text("Done — Hand Back to Agent")
                            .font(.caption.weight(.bold))
                            .lineLimit(1)
                    }
                    .foregroundStyle(.white)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .frame(maxWidth: horizontalSizeClass == .compact ? .infinity : nil)
                    .background(PocketTheme.ok, in: Capsule())
                }
                .buttonStyle(.plain)
                .disabled(browserStore.isResolvingHelp || appLock.isLocked)
                .accessibilityIdentifier("nativeBrowser.handBackButton")

                Button {
                    HapticsManager.shared.trigger(.warning, isLocked: appLock.isLocked)
                    isKeyboardActive = false
                    Task {
                        let outcome = await browserStore.resolveHelp(
                            helpID: help.helpId,
                            outcome: .cancel,
                            explicitUserAction: true
                        )
                        if case .resolved = outcome {
                            handoffBannerMessage = "Cancelled browser handoff."
                        }
                    }
                } label: {
                    Text("Cancel")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PocketTheme.text)
                        .padding(.horizontal, 11)
                        .padding(.vertical, 8)
                        .background(PocketTheme.background, in: Capsule())
                        .overlay(Capsule().stroke(PocketTheme.borderStrong, lineWidth: 0.75))
                }
                .buttonStyle(.plain)
                .disabled(browserStore.isResolvingHelp || appLock.isLocked)
                .accessibilityIdentifier("nativeBrowser.cancelHelpButton")
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(PocketTheme.warn.opacity(0.12))
        .overlay(alignment: .bottom) {
            Rectangle().fill(PocketTheme.warn.opacity(0.35)).frame(height: 0.75)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("nativeBrowser.helpBanner")
    }

    private func handoffCompletedBanner(_ message: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "checkmark.seal.fill")
                .font(.caption)
                .foregroundStyle(PocketTheme.ok)
            Text(message)
                .font(.caption.weight(.medium))
                .foregroundStyle(PocketTheme.text)
            Spacer(minLength: 4)
            Button("Close") {
                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                browserStore.disconnectAndWipe()
                onDismiss()
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(PocketTheme.accent)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .background(PocketTheme.ok.opacity(0.12))
        .accessibilityIdentifier("nativeBrowser.handoffDoneBanner")
    }

    // MARK: - Compact Navigation & URL Toolbar

    private var compactNavigationToolbar: some View {
        HStack(spacing: 6) {
            Button {
                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                browserStore.goBack(explicitUserAction: true)
            } label: {
                Image(systemName: "chevron.left")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PocketTheme.text)
                    .frame(width: 28, height: 28)
            }
            .buttonStyle(.plain)
            .disabled(browserStore.connectionState != .connected)
            .accessibilityLabel("Back")
            .accessibilityIdentifier("nativeBrowser.backButton")

            if horizontalSizeClass != .compact {
                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    browserStore.goForward(explicitUserAction: true)
                } label: {
                    Image(systemName: "chevron.right")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PocketTheme.text)
                        .frame(width: 28, height: 28)
                }
                .buttonStyle(.plain)
                .disabled(browserStore.connectionState != .connected)
                .accessibilityLabel("Forward")
                .accessibilityIdentifier("nativeBrowser.forwardButton")
            }

            Button {
                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                browserStore.reload(explicitUserAction: true)
            } label: {
                Image(systemName: "arrow.clockwise")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PocketTheme.text)
                    .frame(width: 28, height: 28)
            }
            .buttonStyle(.plain)
            .disabled(browserStore.connectionState != .connected)
            .accessibilityLabel("Reload")
            .accessibilityIdentifier("nativeBrowser.reloadButton")

            HStack(spacing: 5) {
                Image(systemName: browserStore.currentURL.hasPrefix("https://") ? "lock.fill" : "globe")
                    .font(.caption2)
                    .foregroundStyle(
                        browserStore.currentURL.hasPrefix("https://") ? PocketTheme.ok : PocketTheme.textDim
                    )
                TextField("Search or enter https:// URL", text: $urlDraft, onEditingChanged: { editing in
                    isEditingURL = editing
                    if editing {
                        isKeyboardActive = false
                    }
                })
                .font(.caption.monospaced())
                .foregroundStyle(PocketTheme.text)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled(true)
                .keyboardType(.URL)
                .submitLabel(.go)
                .focused($isURLFieldFocused)
                .onSubmit {
                    isURLFieldFocused = false
                    isEditingURL = false
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    _ = browserStore.navigate(rawInput: urlDraft, explicitUserAction: true)
                }
                .accessibilityIdentifier("nativeBrowser.urlField")

                if isEditingURL && !urlDraft.isEmpty {
                    Button {
                        urlDraft = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.caption2)
                            .foregroundStyle(PocketTheme.textDim)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 6)
            .background(PocketTheme.elevated, in: Capsule())
            .overlay(Capsule().stroke(isURLFieldFocused ? PocketTheme.accent : PocketTheme.border, lineWidth: 0.75))

            Button {
                HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                isURLFieldFocused = false
                isKeyboardActive.toggle()
            } label: {
                Image(systemName: isKeyboardActive ? "keyboard.chevron.compact.down" : "keyboard")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(isKeyboardActive ? .white : PocketTheme.accent)
                    .frame(width: 32, height: 28)
                    .background(
                        isKeyboardActive ? PocketTheme.accent : PocketTheme.accent.opacity(0.12),
                        in: Capsule()
                    )
            }
            .buttonStyle(.plain)
            .disabled(browserStore.connectionState != .connected)
            .accessibilityLabel(isKeyboardActive ? "Hide Remote Keyboard" : "Show Remote Keyboard")
            .accessibilityIdentifier("nativeBrowser.keyboardButton")
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(PocketTheme.background)
        .overlay(alignment: .bottom) {
            Rectangle().fill(PocketTheme.border).frame(height: 0.5)
        }
    }

    // MARK: - Optional Tab Strip

    private var tabStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(browserStore.tabs) { tab in
                    HStack(spacing: 4) {
                        Button {
                            HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                            browserStore.selectTab(tab.id, explicitUserAction: true)
                        } label: {
                            Text(tab.title.isEmpty ? (tab.url.isEmpty ? "New Tab" : tab.url) : tab.title)
                                .font(.caption2.weight(tab.selected ? .semibold : .regular))
                                .foregroundStyle(tab.selected ? .white : PocketTheme.text)
                                .lineLimit(1)
                                .frame(maxWidth: 140)
                        }
                        .buttonStyle(.plain)

                        if browserStore.tabs.count > 1 {
                            Button {
                                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                                browserStore.closeTab(tab.id, explicitUserAction: true)
                            } label: {
                                Image(systemName: "xmark")
                                    .font(.system(size: 9, weight: .bold))
                                    .foregroundStyle(tab.selected ? .white.opacity(0.85) : PocketTheme.textDim)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 9)
                    .padding(.vertical, 4)
                    .background(tab.selected ? PocketTheme.accent : PocketTheme.elevated, in: Capsule())
                }

                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    browserStore.newTab(explicitUserAction: true)
                } label: {
                    Image(systemName: "plus")
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(PocketTheme.accent)
                        .frame(width: 24, height: 24)
                        .background(PocketTheme.elevated, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("New Browser Tab")
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
        }
        .background(PocketTheme.background)
        .overlay(alignment: .bottom) {
            Rectangle().fill(PocketTheme.border).frame(height: 0.5)
        }
    }

    // MARK: - Status Notices Strip

    @ViewBuilder
    private var noticesStrip: some View {
        if browserStore.sandboxAvailable == false {
            HStack(spacing: 6) {
                Image(systemName: "info.circle")
                    .font(.caption2)
                    .foregroundStyle(PocketTheme.textDim)
                Text("Renderer sandbox is off on this host (as with playwright-cli).")
                    .font(.caption2)
                    .foregroundStyle(PocketTheme.textDim)
                Spacer()
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 4)
            .background(PocketTheme.elevated)
        }

        if browserStore.agentControlActive || browserStore.agentActivityNotice {
            HStack(spacing: 6) {
                ProgressView().controlSize(.mini)
                Text(
                    browserStore.agentControlActive
                        ? "The agent is controlling this browser\(browserStore.agentControlTool.map { " (\($0))" } ?? "")."
                        : "The agent is also controlling this browser."
                )
                .font(.caption2.weight(.medium))
                .foregroundStyle(PocketTheme.accent)
                Spacer()
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 5)
            .background(PocketTheme.accent.opacity(0.08))
        }

        if let copied = browserStore.lastClipboardText {
            HStack(spacing: 8) {
                Image(systemName: copied.isEmpty ? "doc.on.doc" : "checkmark.circle.fill")
                    .font(.caption)
                    .foregroundStyle(copied.isEmpty ? PocketTheme.textDim : PocketTheme.ok)
                Text(
                    copied.isEmpty
                        ? "Nothing selected to copy."
                        : (browserStore.lastClipboardTruncated ? "Selection copied (100 KB limit)." : "Selection ready to copy.")
                )
                .font(.caption2)
                .foregroundStyle(PocketTheme.text)
                Spacer()
                if !copied.isEmpty {
                    Button("Copy") {
                        UIPasteboard.general.string = copied
                        HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                        browserStore.clearClipboardFeedback()
                    }
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(PocketTheme.accent)
                }
                Button {
                    browserStore.clearClipboardFeedback()
                } label: {
                    Image(systemName: "xmark")
                        .font(.caption2)
                        .foregroundStyle(PocketTheme.textDim)
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 5)
            .background(PocketTheme.elevated)
        }

        if let error = browserStore.errorMessage {
            HStack(spacing: 8) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.caption)
                    .foregroundStyle(PocketTheme.danger)
                Text(error)
                    .font(.caption2)
                    .foregroundStyle(PocketTheme.text)
                    .lineLimit(2)
                Spacer()
                if browserStore.fatalError == nil {
                    Button("Retry") {
                        browserStore.reconnectNow()
                    }
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(PocketTheme.accent)
                }
                Button("Full Web") {
                    browserStore.disconnectAndWipe()
                    onOpenFullWebView(request.fullWebHashRoute)
                }
                .font(.caption2.weight(.semibold))
                .foregroundStyle(PocketTheme.accent)
                Button {
                    browserStore.dismissErrorBanner()
                } label: {
                    Image(systemName: "xmark")
                        .font(.caption2)
                        .foregroundStyle(PocketTheme.textDim)
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(PocketTheme.danger.opacity(0.10))
            .accessibilityIdentifier("nativeBrowser.errorBanner")
        }
    }

    // MARK: - Live 60 fps Viewport Canvas

    private var viewportContainer: some View {
        GeometryReader { proxy in
            ZStack {
                Color(red: 0x10 / 255.0, green: 0x13 / 255.0, blue: 0x18 / 255.0)

                NativeBrowserSurfaceRepresentable(
                    frame: appLock.isLocked ? nil : browserStore.currentFrame,
                    zoomScale: browserStore.zoomScale,
                    panOffset: browserStore.panOffset,
                    isDragMode: isDragMode,
                    isKeyboardActive: $isKeyboardActive,
                    isLocked: appLock.isLocked,
                    onTap: { point, size, contentSize in
                        isURLFieldFocused = false
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        _ = browserStore.sendTap(
                            at: point,
                            viewportSize: size,
                            contentSize: contentSize,
                            explicitUserAction: true
                        )
                    },
                    onDragPointer: { event, point, size, contentSize in
                        _ = browserStore.sendPointerDragEvent(
                            event,
                            at: point,
                            viewportSize: size,
                            contentSize: contentSize,
                            explicitUserAction: true
                        )
                    },
                    onScroll: { point, dx, dy, size, contentSize in
                        _ = browserStore.sendScroll(
                            at: point,
                            deltaX: dx,
                            deltaY: dy,
                            viewportSize: size,
                            contentSize: contentSize,
                            explicitUserAction: true
                        )
                    },
                    onZoomPanChanged: { scale, pan, size, contentSize in
                        browserStore.applyZoomAndPan(
                            scale: scale,
                            pan: pan,
                            viewportSize: size,
                            contentSize: contentSize
                        )
                    },
                    onInsertText: { text in
                        browserStore.sendInsertText(text, explicitUserAction: true)
                    },
                    onNavigationKey: { key, modifiers in
                        browserStore.sendNavigationKey(key, modifiers: modifiers, explicitUserAction: true)
                    },
                    onCopyShortcut: {
                        browserStore.sendCopy(explicitUserAction: true)
                    }
                )
                .accessibilityIdentifier("nativeBrowser.viewportCanvas")

                if browserStore.currentFrame == nil {
                    VStack(spacing: 12) {
                        if browserStore.connectionState == .closed {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .font(.title2)
                                .foregroundStyle(PocketTheme.warn)
                            Text(browserStore.fatalError?.errorDescription ?? "Shared browser unavailable.")
                                .font(.footnote)
                                .foregroundStyle(.white.opacity(0.88))
                                .multilineTextAlignment(.center)
                                .padding(.horizontal, 24)
                            Button("Open Full Web View") {
                                browserStore.disconnectAndWipe()
                                onOpenFullWebView(request.fullWebHashRoute)
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(PocketTheme.accent)
                            .accessibilityIdentifier("nativeBrowser.fallbackWebButton")
                        } else {
                            ProgressView()
                                .tint(.white)
                            Text(
                                browserStore.connectionState == .reconnecting
                                    ? "Reconnecting to shared Chromium…"
                                    : "Connecting to shared Chromium…"
                            )
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(.white.opacity(0.85))
                        }
                    }
                    .padding(20)
                }

                // Floating "Type" quick-raise pill when the remote page focused an input field.
                if browserStore.isRemoteEditable && !isKeyboardActive && browserStore.currentFrame != nil {
                    VStack {
                        Spacer()
                        HStack {
                            Spacer()
                            Button {
                                HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                                isURLFieldFocused = false
                                isKeyboardActive = true
                            } label: {
                                Label("Type", systemImage: "keyboard")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.white)
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 8)
                                    .background(PocketTheme.accent, in: Capsule())
                                    .shadow(color: Color.black.opacity(0.25), radius: 6, y: 2)
                            }
                            .buttonStyle(.plain)
                            .padding(12)
                            .accessibilityIdentifier("nativeBrowser.floatingTypeButton")
                        }
                    }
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
            isMobile: isPhoneIdiom
        )
    }

    // MARK: - Remote Keyboard Quick-Key Accessory Strip

    private var keyboardQuickKeysBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                quickKeyPill("Tab") { browserStore.sendNavigationKey(.tab, explicitUserAction: true) }
                quickKeyPill("Esc") { browserStore.sendNavigationKey(.escape, explicitUserAction: true) }
                quickKeyPill("←") { browserStore.sendNavigationKey(.arrowLeft, explicitUserAction: true) }
                quickKeyPill("↑") { browserStore.sendNavigationKey(.arrowUp, explicitUserAction: true) }
                quickKeyPill("↓") { browserStore.sendNavigationKey(.arrowDown, explicitUserAction: true) }
                quickKeyPill("→") { browserStore.sendNavigationKey(.arrowRight, explicitUserAction: true) }
                quickKeyPill("Enter") { browserStore.sendNavigationKey(.enter, explicitUserAction: true) }
                quickKeyPill("Paste") {
                    if let text = UIPasteboard.general.string, !text.isEmpty {
                        browserStore.sendInsertText(text, explicitUserAction: true)
                    }
                }
                quickKeyPill("Done") {
                    isKeyboardActive = false
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
        }
        .background(PocketTheme.elevated)
        .overlay(alignment: .top) {
            Rectangle().fill(PocketTheme.border).frame(height: 0.5)
        }
        .accessibilityIdentifier("nativeBrowser.keyboardAccessory")
    }

    private func quickKeyPill(_ label: String, action: @escaping () -> Void) -> some View {
        Button {
            HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
            action()
        } label: {
            Text(label)
                .font(.caption.weight(.semibold))
                .foregroundStyle(PocketTheme.text)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .stroke(PocketTheme.border, lineWidth: 0.75)
                )
        }
        .buttonStyle(.plain)
    }

    private var lockedPlaceholderView: some View {
        VStack(spacing: 12) {
            Image(systemName: "lock.fill")
                .font(.system(size: 32, weight: .semibold))
                .foregroundStyle(PocketTheme.textDim)
            Text("Unlock PocketAgent to view the shared browser.")
                .font(.subheadline)
                .foregroundStyle(PocketTheme.textDim)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(24)
    }
}

// MARK: - Hardware-Composited 60 fps UIKit Screencast Surface & Keyboard Responder

private struct NativeBrowserSurfaceRepresentable: UIViewRepresentable {
    let frame: NativeBrowserFrame?
    let zoomScale: Double
    let panOffset: NativeBrowserPoint
    let isDragMode: Bool
    @Binding var isKeyboardActive: Bool
    let isLocked: Bool

    let onTap: (NativeBrowserPoint, NativeBrowserSize, NativeBrowserSize?) -> Void
    let onDragPointer: (NativeBrowserMouseEvent, NativeBrowserPoint, NativeBrowserSize, NativeBrowserSize?) -> Void
    let onScroll: (NativeBrowserPoint, Double, Double, NativeBrowserSize, NativeBrowserSize?) -> Void
    let onZoomPanChanged: (Double, NativeBrowserPoint, NativeBrowserSize, NativeBrowserSize?) -> Void
    let onInsertText: (String) -> Void
    let onNavigationKey: (NativeBrowserNavigationKey, Int) -> Void
    let onCopyShortcut: () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    func makeUIView(context: Context) -> NativeBrowserSurfaceUIView {
        let view = NativeBrowserSurfaceUIView()
        view.coordinator = context.coordinator
        context.coordinator.surfaceView = view
        return view
    }

    func updateUIView(_ uiView: NativeBrowserSurfaceUIView, context: Context) {
        context.coordinator.parent = self
        uiView.coordinator = context.coordinator

        if isLocked || frame == nil {
            uiView.clearFrameImmediately()
        } else if let frame {
            uiView.applyFrameIfNewer(frame)
        }

        uiView.applyViewportTransform(zoomScale: zoomScale, panOffset: panOffset)
        uiView.syncKeyboardResponder(active: isKeyboardActive && !isLocked)
    }

    static func dismantleUIView(_ uiView: NativeBrowserSurfaceUIView, coordinator: Coordinator) {
        uiView.clearFrameImmediately()
        uiView.syncKeyboardResponder(active: false)
    }

    @MainActor
    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var parent: NativeBrowserSurfaceRepresentable
        weak var surfaceView: NativeBrowserSurfaceUIView?

        private var pinchStartScale: Double = 1.0
        private var pinchStartPan: NativeBrowserPoint = .zero
        private var panStartOffset: NativeBrowserPoint = .zero
        private var lastPanLocation: CGPoint = .zero
        private var isLongPressDragging: Bool = false

        init(parent: NativeBrowserSurfaceRepresentable) {
            self.parent = parent
        }

        func currentViewportSize() -> NativeBrowserSize {
            let bounds = surfaceView?.bounds.size ?? .zero
            return NativeBrowserSize(width: Double(bounds.width), height: Double(bounds.height))
        }

        func currentContentSize() -> NativeBrowserSize? {
            if let imgSize = surfaceView?.currentImagePixelSize, imgSize.width > 0, imgSize.height > 0 {
                return imgSize
            }
            if let meta = parent.frame?.metadata, meta.deviceWidth > 0, meta.deviceHeight > 0 {
                return NativeBrowserSize(width: meta.deviceWidth, height: meta.deviceHeight)
            }
            return nil
        }

        @objc func handleTap(_ recognizer: UITapGestureRecognizer) {
            guard !parent.isLocked, recognizer.state == .ended, let view = surfaceView else { return }
            let loc = recognizer.location(in: view)
            parent.onTap(
                NativeBrowserPoint(x: Double(loc.x), y: Double(loc.y)),
                currentViewportSize(),
                currentContentSize()
            )
        }

        @objc func handlePinch(_ recognizer: UIPinchGestureRecognizer) {
            guard !parent.isLocked else { return }
            switch recognizer.state {
            case .began:
                pinchStartScale = parent.zoomScale
                pinchStartPan = parent.panOffset
            case .changed, .ended:
                let nextScale = NativeBrowserCoordinateTransform.clampZoom(pinchStartScale * Double(recognizer.scale))
                parent.onZoomPanChanged(nextScale, pinchStartPan, currentViewportSize(), currentContentSize())
            default:
                break
            }
        }

        @objc func handlePan(_ recognizer: UIPanGestureRecognizer) {
            guard !parent.isLocked, let view = surfaceView else { return }
            let loc = recognizer.location(in: view)
            let point = NativeBrowserPoint(x: Double(loc.x), y: Double(loc.y))
            let vpSize = currentViewportSize()
            let contentSize = currentContentSize()

            // Explicit Drag Mode: forward pointer press / move / release directly.
            if parent.isDragMode {
                switch recognizer.state {
                case .began:
                    parent.onDragPointer(.mousePressed, point, vpSize, contentSize)
                case .changed:
                    parent.onDragPointer(.mouseMoved, point, vpSize, contentSize)
                case .ended, .cancelled, .failed:
                    parent.onDragPointer(.mouseReleased, point, vpSize, contentSize)
                default:
                    break
                }
                return
            }

            // Zoomed in with 1 finger -> smooth local pan over the zoomed Chromium canvas.
            if parent.zoomScale > 1.05 && recognizer.numberOfTouches <= 1 {
                switch recognizer.state {
                case .began:
                    panStartOffset = parent.panOffset
                case .changed, .ended:
                    let tr = recognizer.translation(in: view)
                    let nextPan = NativeBrowserPoint(
                        x: panStartOffset.x + Double(tr.x),
                        y: panStartOffset.y + Double(tr.y)
                    )
                    parent.onZoomPanChanged(parent.zoomScale, nextPan, vpSize, contentSize)
                default:
                    break
                }
                return
            }

            // Default 1x (or 2-finger when zoomed): scroll the remote Chromium page.
            switch recognizer.state {
            case .began:
                lastPanLocation = loc
            case .changed:
                let dx = Double(loc.x - lastPanLocation.x)
                let dy = Double(loc.y - lastPanLocation.y)
                lastPanLocation = loc
                if dx != 0 || dy != 0 {
                    parent.onScroll(point, dx, dy, vpSize, contentSize)
                }
            default:
                break
            }
        }

        @objc func handleLongPress(_ recognizer: UILongPressGestureRecognizer) {
            guard !parent.isLocked, !parent.isDragMode, let view = surfaceView else { return }
            let loc = recognizer.location(in: view)
            let point = NativeBrowserPoint(x: Double(loc.x), y: Double(loc.y))
            let vpSize = currentViewportSize()
            let contentSize = currentContentSize()
            switch recognizer.state {
            case .began:
                isLongPressDragging = true
                parent.onDragPointer(.mousePressed, point, vpSize, contentSize)
            case .changed:
                if isLongPressDragging {
                    parent.onDragPointer(.mouseMoved, point, vpSize, contentSize)
                }
            case .ended, .cancelled, .failed:
                if isLongPressDragging {
                    isLongPressDragging = false
                    parent.onDragPointer(.mouseReleased, point, vpSize, contentSize)
                }
            default:
                break
            }
        }

        func gestureRecognizer(
            _ gestureRecognizer: UIGestureRecognizer,
            shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
        ) -> Bool {
            // Allow pinch and pan simultaneously while zooming.
            (gestureRecognizer is UIPinchGestureRecognizer && otherGestureRecognizer is UIPanGestureRecognizer)
                || (gestureRecognizer is UIPanGestureRecognizer && otherGestureRecognizer is UIPinchGestureRecognizer)
        }

        func notifyKeyboardDismissedBySystem() {
            if parent.isKeyboardActive {
                DispatchQueue.main.async {
                    self.parent.isKeyboardActive = false
                }
            }
        }
    }
}

/// UIKit container holding the hardware-composited `UIImageView` and invisible
/// `UIKeyInput` responder for soft + hardware keyboard forwarding.
private final class NativeBrowserSurfaceUIView: UIView {
    weak var coordinator: NativeBrowserSurfaceRepresentable.Coordinator?

    private let imageView: UIImageView = {
        let iv = UIImageView()
        iv.contentMode = .scaleAspectFit
        iv.clipsToBounds = true
        iv.isUserInteractionEnabled = false
        iv.backgroundColor = .clear
        return iv
    }()

    private let keyboardProxy = NativeBrowserKeyboardProxyView()
    private var lastRenderedSequence: UInt64 = 0
    private(set) var currentImagePixelSize: NativeBrowserSize?
    private var currentZoom: Double = 1.0
    private var currentPan: NativeBrowserPoint = .zero

    override init(frame: CGRect) {
        super.init(frame: frame)
        clipsToBounds = true
        backgroundColor = .clear
        addSubview(imageView)
        addSubview(keyboardProxy)
        keyboardProxy.frame = CGRect(x: 0, y: 0, width: 1, height: 1)
        keyboardProxy.alpha = 0.01

        keyboardProxy.onInsertText = { [weak self] text in
            if text == "\n" {
                self?.coordinator?.parent.onNavigationKey(.enter, 0)
            } else {
                self?.coordinator?.parent.onInsertText(text)
            }
        }
        keyboardProxy.onDeleteBackward = { [weak self] in
            self?.coordinator?.parent.onNavigationKey(.backspace, 0)
        }
        keyboardProxy.onNavigationKey = { [weak self] key, modifiers in
            self?.coordinator?.parent.onNavigationKey(key, modifiers)
        }
        keyboardProxy.onCopyShortcut = { [weak self] in
            self?.coordinator?.parent.onCopyShortcut()
        }
        keyboardProxy.onResign = { [weak self] in
            self?.coordinator?.notifyKeyboardDismissedBySystem()
        }

        let tap = UITapGestureRecognizer(target: self, action: #selector(forwardTap(_:)))
        let pinch = UIPinchGestureRecognizer(target: self, action: #selector(forwardPinch(_:)))
        let pan = UIPanGestureRecognizer(target: self, action: #selector(forwardPan(_:)))
        pan.minimumNumberOfTouches = 1
        pan.maximumNumberOfTouches = 2
        let longPress = UILongPressGestureRecognizer(target: self, action: #selector(forwardLongPress(_:)))
        longPress.minimumPressDuration = 0.5

        pinch.delegate = self
        pan.delegate = self

        addGestureRecognizer(tap)
        addGestureRecognizer(pinch)
        addGestureRecognizer(pan)
        addGestureRecognizer(longPress)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        layoutImageView()
    }

    func applyFrameIfNewer(_ frame: NativeBrowserFrame) {
        guard frame.sequence != lastRenderedSequence else { return }
        lastRenderedSequence = frame.sequence
        guard let decoded = UIImage(data: frame.jpegData) else { return }
        imageView.image = decoded
        currentImagePixelSize = NativeBrowserSize(
            width: Double(decoded.size.width * decoded.scale),
            height: Double(decoded.size.height * decoded.scale)
        )
        layoutImageView()
    }

    func clearFrameImmediately() {
        lastRenderedSequence = 0
        imageView.image = nil
        currentImagePixelSize = nil
    }

    func applyViewportTransform(zoomScale: Double, panOffset: NativeBrowserPoint) {
        currentZoom = zoomScale
        currentPan = panOffset
        layoutImageView()
    }

    func syncKeyboardResponder(active: Bool) {
        if active {
            if !keyboardProxy.isFirstResponder {
                _ = keyboardProxy.becomeFirstResponder()
            }
        } else {
            if keyboardProxy.isFirstResponder {
                _ = keyboardProxy.resignFirstResponder()
            }
        }
    }

    private func layoutImageView() {
        let vpSize = NativeBrowserSize(width: Double(bounds.width), height: Double(bounds.height))
        let contentSize = currentImagePixelSize ?? vpSize
        guard vpSize.width > 0, vpSize.height > 0, contentSize.width > 0, contentSize.height > 0 else {
            imageView.frame = bounds
            return
        }
        let rect = NativeBrowserCoordinateTransform.renderedFrameRect(
            viewportSize: vpSize,
            contentSize: contentSize,
            zoomScale: currentZoom,
            panOffset: currentPan
        )
        imageView.frame = CGRect(x: rect.left, y: rect.top, width: rect.width, height: rect.height)
    }

    @objc private func forwardTap(_ r: UITapGestureRecognizer) { coordinator?.handleTap(r) }
    @objc private func forwardPinch(_ r: UIPinchGestureRecognizer) { coordinator?.handlePinch(r) }
    @objc private func forwardPan(_ r: UIPanGestureRecognizer) { coordinator?.handlePan(r) }
    @objc private func forwardLongPress(_ r: UILongPressGestureRecognizer) { coordinator?.handleLongPress(r) }
}

extension NativeBrowserSurfaceUIView: UIGestureRecognizerDelegate {
    func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
        coordinator?.gestureRecognizer(gestureRecognizer, shouldRecognizeSimultaneouslyWith: otherGestureRecognizer) ?? false
    }
}

/// Invisible `UIKeyInput` responder forwarding iOS soft keyboard & external
/// hardware keyboard input explicitly into the remote Chromium page.
private final class NativeBrowserKeyboardProxyView: UIView, UIKeyInput, UITextInputTraits {
    var onInsertText: ((String) -> Void)?
    var onDeleteBackward: (() -> Void)?
    var onNavigationKey: ((NativeBrowserNavigationKey, Int) -> Void)?
    var onCopyShortcut: (() -> Void)?
    var onResign: (() -> Void)?

    var autocorrectionType: UITextAutocorrectionType = .no
    var autocapitalizationType: UITextAutocapitalizationType = .none
    var spellCheckingType: UITextSpellCheckingType = .no
    var smartQuotesType: UITextSmartQuotesType = .no
    var smartDashesType: UITextSmartDashesType = .no
    var smartInsertDeleteType: UITextSmartInsertDeleteType = .no

    override var canBecomeFirstResponder: Bool { true }

    var hasText: Bool { true }

    func insertText(_ text: String) {
        guard !text.isEmpty else { return }
        onInsertText?(text)
    }

    func deleteBackward() {
        onDeleteBackward?()
    }

    override func resignFirstResponder() -> Bool {
        let result = super.resignFirstResponder()
        if result {
            onResign?()
        }
        return result
    }

    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        var handled = false
        for press in presses {
            guard let key = press.key else { continue }
            let mods = cdpModifiers(from: key.modifierFlags)
            if (key.modifierFlags.contains(.command) || key.modifierFlags.contains(.control)),
               key.charactersIgnoringModifiers.lowercased() == "c" {
                onCopyShortcut?()
                handled = true
                continue
            }
            if let navKey = mapUIKey(key) {
                onNavigationKey?(navKey, mods)
                handled = true
            }
        }
        if !handled {
            super.pressesBegan(presses, with: event)
        }
    }

    private func cdpModifiers(from flags: UIKeyModifierFlags) -> Int {
        var mask = 0
        if flags.contains(.alternate) { mask |= 1 }
        if flags.contains(.control) { mask |= 2 }
        if flags.contains(.command) { mask |= 4 }
        if flags.contains(.shift) { mask |= 8 }
        return mask
    }

    private func mapUIKey(_ key: UIKey) -> NativeBrowserNavigationKey? {
        switch key.keyCode {
        case .keyboardReturnOrEnter, .keypadEnter: return .enter
        case .keyboardDeleteOrBackspace: return .backspace
        case .keyboardTab: return .tab
        case .keyboardEscape: return .escape
        case .keyboardDeleteForward: return .delete
        case .keyboardLeftArrow: return .arrowLeft
        case .keyboardUpArrow: return .arrowUp
        case .keyboardRightArrow: return .arrowRight
        case .keyboardDownArrow: return .arrowDown
        case .keyboardHome: return .home
        case .keyboardEnd: return .end
        case .keyboardPageUp: return .pageUp
        case .keyboardPageDown: return .pageDown
        default: return nil
        }
    }
}
#endif
