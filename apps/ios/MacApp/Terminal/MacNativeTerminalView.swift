#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - Full Native 120 Hz macOS CoreText PTY Terminal View (PA-420)

/// Pure AppKit/CoreText 120 Hz PTY terminal view for `PocketAgentMac` (PA-420,
/// mirrors iOS PA-394 `NativeTerminalView` and PA-362 macro strip).
///
/// Features:
/// - `NSView.displayLink` (`CADisplayLink`, 60–120 Hz) + CoreText `CTLine` renderer
///   over `TerminalBufferEngine` (VT100/xterm-256color/truecolor, 5,000-line bounded
///   strictly memory-only scrollback, alternate screen, bracketed paste, write-only
///   OSC 52 refusing `?` reads and never logging clipboard) and `NativeTerminalClient`
///   (`WS [/h/<hostId>]/api/ws?v=21`, `afterSeq`/`epoch` replay on reconnect).
/// - Full macOS keyboard & IME handling: Option-as-Meta toggle, `NSTextInputClient`
///   CJK composing text buffered until commit without duplication, safe bracketed
///   paste stripping ESC/control chars, Ctrl/Cmd shortcuts, and `⌘+`/`⌘-`/`⌘0` zoom (9–28 pt).
/// - Native mouse selection (drag, double-click word, triple-click line), `⌘C`/`⌘V`,
///   and clickable URL / commit-hash copy affordances (`⌘`-click, context menu, and
///   toolbar **Links** popover).
/// - Dark `#0b0e13` chrome, write-only OSC 52 toast, toolbar controls (**⌥ Meta**,
///   **Links**, **Diff**, **Files**, **Inspector**, **Wake**, **Web** xterm.js fallback,
///   **Stop** confirmation dialog), and editable `MacTerminalMacroBarView`.
/// - Strictly memory-only buffers wiped immediately on dismiss, App Lock, logout,
///   server switch, origin edit, or deletion.
public struct MacNativeTerminalView: View {
    @ObservedObject var appState: MacAppState
    @ObservedObject var terminalStore: NativeTerminalStore
    @ObservedObject var macroStore: TerminalMacroStore

    public let profile: ServerProfile
    public let sessionID: String
    public let hostID: String?
    public let initialTitle: String
    public let agentDisplayName: String
    public let cwd: String?
    public let isLive: Bool
    public let adopted: Bool
    public let skipPermissionsEnabled: Bool
    public let isInspectorOpen: Bool
    public let onOpenWebFallback: (String) -> Void
    public let onOpenDiffViewer: (DiffViewerOpenRequest) -> Void
    public let onOpenFilesInspector: () -> Void
    public let onToggleInspector: () -> Void
    public let onToast: (NativeToastPayload) -> Void
    public let onSessionStopped: () -> Void

    @State private var fontSizePt: Int
    @State private var isScrolledUp: Bool = false
    @State private var isWakeLeaseActive: Bool = false
    @State private var wakeLeaseOwnerID = UUID()
    @State private var focusRequestToken: Int = 0
    @State private var scrollToBottomToken: Int = 0
    @State private var clearScrollbackToken: Int = 0
    @ObservedObject private var summaryManager = MacOnDeviceSummaryManager.shared
    @State private var showMacroEditor: Bool = false
    @State private var showTokensPopover: Bool = false
    @State private var showOnDeviceSummary: Bool = false
    @State private var confirmingStop: Bool = false

    private let fontPrefStore = NativeTerminalFontPreferenceStore()

    public init(
        appState: MacAppState,
        terminalStore: NativeTerminalStore,
        macroStore: TerminalMacroStore = .shared,
        profile: ServerProfile,
        sessionID: String,
        hostID: String?,
        initialTitle: String,
        agentDisplayName: String = "Shell",
        cwd: String? = nil,
        isLive: Bool = true,
        adopted: Bool = false,
        skipPermissionsEnabled: Bool = false,
        isInspectorOpen: Bool = false,
        onOpenWebFallback: @escaping (String) -> Void,
        onOpenDiffViewer: @escaping (DiffViewerOpenRequest) -> Void,
        onOpenFilesInspector: @escaping () -> Void,
        onToggleInspector: @escaping () -> Void,
        onToast: @escaping (NativeToastPayload) -> Void,
        onSessionStopped: @escaping () -> Void = {}
    ) {
        self.appState = appState
        self.terminalStore = terminalStore
        self.macroStore = macroStore
        self.profile = profile
        self.sessionID = sessionID
        self.hostID = hostID
        self.initialTitle = initialTitle
        self.agentDisplayName = agentDisplayName
        self.cwd = cwd
        self.isLive = isLive
        self.adopted = adopted
        self.skipPermissionsEnabled = skipPermissionsEnabled
        self.isInspectorOpen = isInspectorOpen
        self.onOpenWebFallback = onOpenWebFallback
        self.onOpenDiffViewer = onOpenDiffViewer
        self.onOpenFilesInspector = onOpenFilesInspector
        self.onToggleInspector = onToggleInspector
        self.onToast = onToast
        self.onSessionStopped = onSessionStopped
        let loaded = NativeTerminalFontPreferenceStore().loadFontSize(isPad: false)
        _fontSizePt = State(initialValue: MacTerminalFontZoom.clamp(loaded))
    }

    private var sessionHashRoute: String {
        FastPathRouteBuilder.sessionHash(sessionID: sessionID, hostID: hostID)
    }

    private var colorBadge: HostColorBadgeInfo? {
        HostColorTagResolver.resolveBadge(for: profile, hostID: hostID)
    }

    private var diffViewerRequest: DiffViewerOpenRequest? {
        guard NativeChromeValidator.isValidOpaqueID(sessionID) else { return nil }
        let safeHost = hostID.flatMap { NativeChromeValidator.isValidOpaqueID($0) ? $0 : nil }
        return DiffViewerOpenRequest(
            sessionId: sessionID,
            hostId: safeHost,
            kind: .session,
            initialTab: .diff,
            transport: .terminal
        )
    }

    public var body: some View {
        VStack(spacing: 0) {
            topToolbar

            if terminalStore.skipPermissionsEnabled {
                skipPermissionsBanner
            }

            if terminalStore.adopted && !terminalStore.takeOverAdoptedSize {
                adoptedPaneBanner
            }

            if let notice = statusNoticeText {
                statusNoticeBar(notice)
            }

            ZStack(alignment: .bottomTrailing) {
                MacCoreTextTerminalRepresentable(
                    store: terminalStore,
                    fontSizePt: $fontSizePt,
                    isScrolledUp: $isScrolledUp,
                    optionAsMeta: appState.terminalOptionAsMeta,
                    isLocked: appState.isLocked,
                    bufferRevision: terminalStore.bufferRevision,
                    focusRequestToken: focusRequestToken,
                    scrollToBottomToken: scrollToBottomToken,
                    clearScrollbackToken: clearScrollbackToken,
                    autoFocusOnAttach: true,
                    onFontSizeChanged: { next in
                        fontPrefStore.saveFontSize(next)
                    },
                    onToggleOptionAsMeta: {
                        appState.setTerminalOptionAsMeta(!appState.terminalOptionAsMeta)
                    },
                    onShowToast: { toast in
                        onToast(toast)
                    }
                )
                .accessibilityIdentifier("macNativeTerminal.canvas")

                if isScrolledUp && !appState.isLocked {
                    Button {
                        scrollToBottomToken &+= 1
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "arrow.down")
                                .font(.caption2.weight(.bold))
                            Text("Latest")
                                .font(.caption2.weight(.semibold))
                        }
                        .foregroundStyle(.white)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(MacTerminalTheme.accent.opacity(0.9), in: Capsule())
                        .shadow(color: .black.opacity(0.45), radius: 5, y: 2)
                    }
                    .buttonStyle(.plain)
                    .padding(.trailing, 14)
                    .padding(.bottom, 12)
                    .accessibilityIdentifier("macNativeTerminal.jumpToBottomButton")
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(MacTerminalTheme.background)

            if !appState.isLocked {
                MacTerminalMacroBarView(
                    macroStore: macroStore,
                    isLocked: appState.isLocked,
                    isDisabled: !terminalStore.canSendInput,
                    compact: false,
                    onTriggerMacro: { macro in
                        _ = terminalStore.sendInput(macro.effectiveSequence)
                        focusRequestToken &+= 1
                    },
                    onSendInterrupt: {
                        terminalStore.sendSignal(.sigint)
                        focusRequestToken &+= 1
                    },
                    onSendEscape: {
                        _ = terminalStore.sendInput("\u{1B}")
                        focusRequestToken &+= 1
                    },
                    onClearScrollback: {
                        clearScrollbackToken &+= 1
                        focusRequestToken &+= 1
                    },
                    onOpenEditor: {
                        showMacroEditor = true
                    }
                )
            }
        }
        .background(MacTerminalTheme.background)
        .sheet(isPresented: $showMacroEditor) {
            MacTerminalMacroEditorSheet(appState: appState, macroStore: macroStore) {
                showMacroEditor = false
                focusRequestToken &+= 1
            }
        }
        .sheet(isPresented: $showOnDeviceSummary, onDismiss: {
            summaryManager.clearAll()
        }) {
            MacOnDeviceSummarySheet(appState: appState, manager: summaryManager) {
                showOnDeviceSummary = false
                summaryManager.clearAll()
            }
        }
        .confirmationDialog(
            "Stop terminal \"\(terminalStore.title)\"?",
            isPresented: $confirmingStop,
            titleVisibility: .visible
        ) {
            Button("Stop Session", role: .destructive) {
                Task { @MainActor in
                    let stopped = await terminalStore.stopActiveSession()
                    if stopped {
                        onSessionStopped()
                    }
                }
            }
            .accessibilityIdentifier("macNativeTerminal.confirmStopButton")
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("The running shell process will be terminated. Conversation history stays saved.")
        }
        .onAppear {
            attachIfUnlocked()
        }
        .onChange(of: sessionID) { _, _ in
            attachIfUnlocked()
        }
        .onChange(of: hostID) { _, _ in
            attachIfUnlocked()
        }
        .onChange(of: profile.id) { _, _ in
            releaseWakeLease()
            dismissTransientUI()
            attachIfUnlocked()
        }
        .onChange(of: appState.isLocked) { _, locked in
            if locked {
                releaseWakeLease()
                dismissTransientUI()
                terminalStore.disconnectAndWipe()
            } else {
                attachIfUnlocked()
            }
        }
        .onChange(of: appState.memoryWipeSequence) { _, _ in
            releaseWakeLease()
            dismissTransientUI()
            terminalStore.disconnectAndWipe()
        }
        .onDisappear {
            releaseWakeLease()
            dismissTransientUI()
            terminalStore.disconnectAndWipeIfMatching(
                profileID: profile.id,
                sessionID: sessionID,
                hostID: hostID
            )
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("macNativeTerminal.root")
    }

    // MARK: - Toolbar

    private var topToolbar: some View {
        HStack(spacing: 8) {
            HStack(spacing: 6) {
                Circle()
                    .fill(MacTerminalChromeHelpers.statusColor(for: terminalStore))
                    .frame(width: 8, height: 8)
                    .help(terminalStore.connectionState.displayLabel)

                Text(terminalStore.title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(MacTerminalTheme.foreground)
                    .lineLimit(1)
                    .truncationMode(.tail)

                if let badge = colorBadge {
                    MacHostColorBadgePill(badge: badge, isDarkSurface: true, compact: true)
                }

                Menu {
                    Button("Zoom In (⌘+)") {
                        applyFontSize(MacTerminalFontZoom.zoomIn(from: fontSizePt))
                    }
                    .disabled(fontSizePt >= MacTerminalFontZoom.maxFontSizePt)
                    Button("Zoom Out (⌘-)") {
                        applyFontSize(MacTerminalFontZoom.zoomOut(from: fontSizePt))
                    }
                    .disabled(fontSizePt <= MacTerminalFontZoom.minFontSizePt)
                    Button("Reset Zoom (⌘0)") {
                        applyFontSize(MacTerminalFontZoom.reset())
                    }
                    .disabled(fontSizePt == MacTerminalFontZoom.defaultFontSizePt)
                } label: {
                    Text("\(terminalStore.cols)×\(terminalStore.rows) · \(fontSizePt)pt")
                        .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                        .foregroundStyle(MacTerminalTheme.textDim)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(Color.white.opacity(0.07), in: Capsule())
                }
                .menuStyle(.borderlessButton)
                .fixedSize()
                .disabled(appState.isLocked)
                .help("Terminal grid size & font zoom (⌘+ / ⌘- / ⌘0)")
                .accessibilityIdentifier("macNativeTerminal.gridSizeBadge")
            }

            Spacer(minLength: 6)

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    toolbarPill(
                        title: "⌥ Meta",
                    systemImage: nil,
                    isActive: appState.terminalOptionAsMeta,
                    tint: MacTerminalTheme.accent,
                    help: appState.terminalOptionAsMeta
                        ? "Option acts as Meta (ESC prefix). Click for macOS accents."
                        : "Option produces macOS accents. Click to send Meta (ESC prefix).",
                    identifier: "macNativeTerminal.optionAsMetaButton"
                ) {
                    appState.setTerminalOptionAsMeta(!appState.terminalOptionAsMeta)
                    focusRequestToken &+= 1
                }

                toolbarPill(
                    title: "Links",
                    systemImage: "link",
                    isActive: showTokensPopover,
                    tint: MacTerminalTheme.accent,
                    help: "Copy detected URLs and commit hashes (or ⌘-click in terminal)",
                    identifier: "macNativeTerminal.linksButton"
                ) {
                    showTokensPopover.toggle()
                }
                .popover(isPresented: $showTokensPopover, arrowEdge: .bottom) {
                    MacTerminalTokensPopoverView(
                        terminalStore: terminalStore,
                        isLocked: appState.isLocked,
                        onCopy: { value, message in
                            guard AppLockPolicy.allowsNativeTerminalClipboardWrite(isLocked: appState.isLocked) else { return }
                            NSPasteboard.general.clearContents()
                            NSPasteboard.general.setString(value, forType: .string)
                            onToast(NativeToastPayload(kind: .clipboard, message: message))
                            showTokensPopover = false
                        }
                    )
                }

                if summaryManager.shouldShowAction(isLocked: appState.isLocked) {
                    toolbarPill(
                        title: "Summarize",
                        systemImage: "sparkles",
                        isActive: showOnDeviceSummary,
                        tint: MacTerminalTheme.accent,
                        help: "Summarize recent terminal log strictly on-device (Apple Intelligence)",
                        identifier: "macNativeTerminal.summarizeButton"
                    ) {
                        guard AppLockPolicy.allowsOnDeviceSummary(isLocked: appState.isLocked) else { return }
                        let recent = terminalStore.engine.exportRecentPlainText(maxLines: 500, maxChars: 64 * 1024)
                        if summaryManager.summarize(
                            rawText: recent,
                            kind: .terminalErrorLog,
                            sourceTitle: terminalStore.title,
                            isLocked: appState.isLocked
                        ) {
                            showOnDeviceSummary = true
                        } else if let msg = summaryManager.errorMessage {
                            onToast(NativeToastPayload(kind: .info, message: msg))
                        }
                    }
                }

                if let diffReq = diffViewerRequest {
                    toolbarPill(
                        title: "Diff",
                        systemImage: "doc.text.magnifyingglass",
                        isActive: false,
                        tint: .white,
                        help: "Open full Git diff viewer (⌘⇧D)",
                        identifier: "macNativeTerminal.diffButton"
                    ) {
                        guard AppLockPolicy.allowsDiffViewerPresentation(isLocked: appState.isLocked) else { return }
                        onOpenDiffViewer(diffReq)
                    }
                }

                toolbarPill(
                    title: "Files",
                    systemImage: "folder",
                    isActive: false,
                    tint: .white,
                    help: "Browse workspace files and Code Reader (⌘⇧O)",
                    identifier: "macNativeTerminal.filesButton"
                ) {
                    guard AppLockPolicy.allowsFileBrowserPresentation(isLocked: appState.isLocked) else { return }
                    onOpenFilesInspector()
                }

                toolbarPill(
                    title: "Inspector",
                    systemImage: isInspectorOpen ? "sidebar.right" : "sidebar.trailing",
                    isActive: isInspectorOpen,
                    tint: MacTerminalTheme.accent,
                    help: isInspectorOpen ? "Hide Workspace Inspector (⌘⌥I)" : "Show Workspace Inspector (⌘⌥I)",
                    identifier: "macNativeTerminal.inspectorButton"
                ) {
                    guard AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked: appState.isLocked) else { return }
                    onToggleInspector()
                }

                toolbarPill(
                    title: "Wake",
                    systemImage: isWakeLeaseActive ? "sun.max.fill" : "sun.max",
                    isActive: isWakeLeaseActive,
                    tint: Color(red: 0xE3 / 255.0, green: 0xB3 / 255.0, blue: 0x41 / 255.0),
                    help: isWakeLeaseActive ? "Display will stay awake while this terminal is open" : "Keep display awake for this terminal",
                    identifier: "macNativeTerminal.wakeButton"
                ) {
                    guard !appState.isLocked else { return }
                    isWakeLeaseActive.toggle()
                    appState.keepAwakeManager.setNativeLease(isWakeLeaseActive, for: wakeLeaseOwnerID)
                    onToast(NativeToastPayload(
                        kind: .info,
                        message: isWakeLeaseActive ? "Display will stay awake" : "Keep Awake off"
                    ))
                }

                toolbarPill(
                    title: "Web",
                    systemImage: "safari",
                    isActive: false,
                    tint: .white,
                    help: "Switch to xterm.js in full Web View",
                    identifier: "macNativeTerminal.webFallbackButton"
                ) {
                    guard !appState.isLocked else { return }
                    onOpenWebFallback(sessionHashRoute)
                }

                if terminalStore.isSessionAlive {
                    Button {
                        guard !appState.isLocked else { return }
                        confirmingStop = true
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "stop.circle.fill")
                                .font(.system(size: 10.5, weight: .semibold))
                            Text("Stop")
                                .font(.system(size: 11, weight: .semibold))
                        }
                        .foregroundStyle(Color(red: 0xFF / 255.0, green: 0x7B / 255.0, blue: 0x72 / 255.0))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(Color(red: 0xFF / 255.0, green: 0x7B / 255.0, blue: 0x72 / 255.0).opacity(0.16), in: Capsule())
                        .overlay(
                            Capsule().stroke(Color(red: 0xFF / 255.0, green: 0x7B / 255.0, blue: 0x72 / 255.0).opacity(0.35), lineWidth: 0.5)
                        )
                    }
                    .buttonStyle(.plain)
                    .disabled(appState.isLocked || terminalStore.isStopping)
                    .help("Stop terminal session…")
                    .accessibilityIdentifier("macNativeTerminal.stopButton")
                }
                }
                .padding(.vertical, 2)
            }
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, 12)
        .frame(height: 40)
        .background(MacTerminalTheme.surfaceElevated)
        .overlay(alignment: .bottom) {
            Rectangle().fill(MacTerminalTheme.border).frame(height: 0.5)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("macNativeTerminal.toolbar")
    }

    private func toolbarPill(
        title: String,
        systemImage: String?,
        isActive: Bool,
        tint: Color,
        help: String,
        identifier: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 4) {
                if let systemImage {
                    Image(systemName: systemImage)
                        .font(.system(size: 10.5, weight: .semibold))
                }
                Text(title)
                    .font(.system(size: 11, weight: .semibold))
                    .lineLimit(1)
            }
            .foregroundStyle(isActive ? Color.white : Color.white.opacity(0.88))
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(isActive ? tint.opacity(0.82) : Color.white.opacity(0.09), in: Capsule())
            .overlay(
                Capsule().stroke(isActive ? tint : Color.white.opacity(0.14), lineWidth: 0.5)
            )
        }
        .buttonStyle(.plain)
        .disabled(appState.isLocked)
        .help(help)
        .accessibilityIdentifier(identifier)
    }

    private var skipPermissionsBanner: some View {
        HStack(spacing: 6) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.caption2)
            Text("Approvals are bypassed for this session.")
                .font(.caption2.weight(.medium))
            Spacer()
        }
        .foregroundStyle(Color(red: 0xE3 / 255.0, green: 0xB3 / 255.0, blue: 0x41 / 255.0))
        .padding(.horizontal, 12)
        .padding(.vertical, 5)
        .background(Color(red: 0x26 / 255.0, green: 0x1E / 255.0, blue: 0x0C / 255.0))
        .accessibilityIdentifier("macNativeTerminal.skipPermissionsBanner")
    }

    private var adoptedPaneBanner: some View {
        HStack(spacing: 8) {
            Image(systemName: "rectangle.on.rectangle")
                .font(.caption2)
                .foregroundStyle(MacTerminalTheme.textDim)
            Text("Mirrored tmux pane (\(terminalStore.cols)×\(terminalStore.rows))")
                .font(.caption2)
                .foregroundStyle(MacTerminalTheme.textDim)
            Spacer()
            Button("Fit Screen") {
                terminalStore.enableAdoptedSizeTakeOver()
            }
            .buttonStyle(.plain)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(MacTerminalTheme.accent)
            .accessibilityIdentifier("macNativeTerminal.fitAdoptedButton")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 5)
        .background(MacTerminalTheme.surfaceElevated)
        .overlay(alignment: .bottom) {
            Rectangle().fill(MacTerminalTheme.border).frame(height: 0.5)
        }
    }

    private var statusNoticeText: String? {
        MacTerminalChromeHelpers.statusNoticeText(for: terminalStore)
    }

    private func statusNoticeBar(_ text: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: terminalStore.fatalMessage != nil ? "exclamationmark.triangle.fill" : "info.circle")
                .font(.caption2)
                .foregroundStyle(
                    terminalStore.fatalMessage != nil
                        ? Color(red: 0xFF / 255.0, green: 0x7B / 255.0, blue: 0x72 / 255.0)
                        : Color(red: 0xD2 / 255.0, green: 0x99 / 255.0, blue: 0x22 / 255.0)
                )
            Text(text)
                .font(.caption2)
                .foregroundStyle(MacTerminalTheme.foreground.opacity(0.9))
                .lineLimit(2)
            Spacer(minLength: 4)
            if terminalStore.connectionState != .connected && terminalStore.isSessionAlive && terminalStore.fatalMessage == nil {
                Button("Reconnect") {
                    terminalStore.reconnectNow()
                }
                .buttonStyle(.plain)
                .font(.caption2.weight(.semibold))
                .foregroundStyle(MacTerminalTheme.accent)
            }
            if terminalStore.fatalMessage != nil {
                Button("Web Terminal") {
                    onOpenWebFallback(sessionHashRoute)
                }
                .buttonStyle(.plain)
                .font(.caption2.weight(.semibold))
                .foregroundStyle(MacTerminalTheme.accent)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 5)
        .background(MacTerminalTheme.surfaceElevated)
        .overlay(alignment: .bottom) {
            Rectangle().fill(MacTerminalTheme.border).frame(height: 0.5)
        }
        .accessibilityIdentifier("macNativeTerminal.noticeBar")
    }

    // MARK: - Lifecycle Helpers

    private func applyFontSize(_ next: Int) {
        let clamped = MacTerminalFontZoom.clamp(next)
        fontSizePt = clamped
        fontPrefStore.saveFontSize(clamped)
    }

    private func attachIfUnlocked() {
        guard !appState.isLocked,
              AppLockPolicy.allowsNativeTerminalPresentation(isLocked: appState.isLocked) else {
            terminalStore.disconnectAndWipe()
            return
        }
        terminalStore.onOSC52ClipboardWrite = { [weak appState] copiedText in
            guard let appState,
                  AppLockPolicy.allowsNativeTerminalClipboardWrite(isLocked: appState.isLocked) else {
                return
            }
            // Write-only OSC 52 clipboard update; never log `copiedText`.
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(copiedText, forType: .string)
            onToast(NativeToastPayload(kind: .clipboard, message: "Copied from terminal"))
        }
        terminalStore.attach(
            profile: profile,
            sessionID: sessionID,
            hostID: hostID,
            title: initialTitle,
            agentDisplayName: agentDisplayName,
            cwd: cwd,
            isLive: isLive,
            adopted: adopted,
            skipPermissionsEnabled: skipPermissionsEnabled
        )
    }

    private func releaseWakeLease() {
        if isWakeLeaseActive {
            isWakeLeaseActive = false
            appState.keepAwakeManager.setNativeLease(false, for: wakeLeaseOwnerID)
        }
    }

    private func dismissTransientUI() {
        confirmingStop = false
        showMacroEditor = false
        showTokensPopover = false
        showOnDeviceSummary = false
        summaryManager.clearAll()
    }
}

// MARK: - Compact Shared CoreText Terminal for `MacWorkspaceInspectorView`

/// Compact CoreText 120 Hz terminal wrapper reused inside `MacWorkspaceInspectorView`'s
/// **Terminal** tab (replaces the plain-text snapshot and single-line command field).
public struct MacCompactTerminalView: View {
    @ObservedObject var appState: MacAppState
    @ObservedObject var terminalStore: NativeTerminalStore
    @ObservedObject var macroStore: TerminalMacroStore

    public let title: String
    public let onOpenWeb: () -> Void
    public let onDetach: () -> Void
    public let onToast: (NativeToastPayload) -> Void

    @State private var fontSizePt: Int = 12
    @State private var isScrolledUp: Bool = false
    @State private var showMacros: Bool = true
    @State private var showMacroEditor: Bool = false
    @State private var focusRequestToken: Int = 0
    @State private var scrollToBottomToken: Int = 0
    @State private var clearScrollbackToken: Int = 0

    public init(
        appState: MacAppState,
        terminalStore: NativeTerminalStore,
        macroStore: TerminalMacroStore = .shared,
        title: String,
        onOpenWeb: @escaping () -> Void,
        onDetach: @escaping () -> Void,
        onToast: @escaping (NativeToastPayload) -> Void
    ) {
        self.appState = appState
        self.terminalStore = terminalStore
        self.macroStore = macroStore
        self.title = title
        self.onOpenWeb = onOpenWeb
        self.onDetach = onDetach
        self.onToast = onToast
    }

    public var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                Circle()
                    .fill(MacTerminalChromeHelpers.statusColor(for: terminalStore))
                    .frame(width: 7, height: 7)
                Text(title)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(MacTerminalTheme.foreground)
                    .lineLimit(1)
                Text("\(terminalStore.cols)×\(terminalStore.rows)")
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundStyle(MacTerminalTheme.textDim)
                Spacer(minLength: 4)

                Button {
                    appState.setTerminalOptionAsMeta(!appState.terminalOptionAsMeta)
                    focusRequestToken &+= 1
                } label: {
                    Text("⌥")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(appState.terminalOptionAsMeta ? .white : MacTerminalTheme.textDim)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 2)
                        .background(
                            appState.terminalOptionAsMeta ? MacTerminalTheme.accent.opacity(0.8) : Color.white.opacity(0.08),
                            in: Capsule()
                        )
                }
                .buttonStyle(.plain)
                .help(appState.terminalOptionAsMeta ? "Option as Meta: On" : "Option as Meta: Off")

                Button {
                    showMacros.toggle()
                } label: {
                    Image(systemName: "command")
                        .font(.system(size: 10))
                        .foregroundStyle(showMacros ? MacTerminalTheme.accent : MacTerminalTheme.textDim)
                }
                .buttonStyle(.plain)
                .help(showMacros ? "Hide macro strip" : "Show macro strip")

                Button("Web", action: onOpenWeb)
                    .controlSize(.mini)
                    .help("Open terminal in xterm.js Web View")

                Button("Detach", action: onDetach)
                    .controlSize(.mini)
                    .help("Detach and wipe paired terminal buffer")
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(MacTerminalTheme.surfaceElevated)
            .overlay(alignment: .bottom) {
                Rectangle().fill(MacTerminalTheme.border).frame(height: 0.5)
            }

            if terminalStore.skipPermissionsEnabled {
                HStack(spacing: 4) {
                    Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 9.5))
                    Text("Approvals bypassed").font(.system(size: 10, weight: .medium))
                    Spacer()
                }
                .foregroundStyle(Color(red: 0xE3 / 255.0, green: 0xB3 / 255.0, blue: 0x41 / 255.0))
                .padding(.horizontal, 10)
                .padding(.vertical, 3)
                .background(Color(red: 0x26 / 255.0, green: 0x1E / 255.0, blue: 0x0C / 255.0))
            }

            if let notice = MacTerminalChromeHelpers.statusNoticeText(for: terminalStore) {
                HStack(spacing: 6) {
                    Text(notice)
                        .font(.system(size: 10))
                        .foregroundStyle(MacTerminalTheme.textDim)
                        .lineLimit(1)
                    Spacer()
                    if terminalStore.connectionState != .connected && terminalStore.isSessionAlive && terminalStore.fatalMessage == nil {
                        Button("Reconnect") {
                            terminalStore.reconnectNow()
                        }
                        .buttonStyle(.plain)
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(MacTerminalTheme.accent)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 4)
                .background(MacTerminalTheme.surfaceElevated)
            }

            ZStack(alignment: .bottomTrailing) {
                MacCoreTextTerminalRepresentable(
                    store: terminalStore,
                    fontSizePt: $fontSizePt,
                    isScrolledUp: $isScrolledUp,
                    optionAsMeta: appState.terminalOptionAsMeta,
                    isLocked: appState.isLocked,
                    bufferRevision: terminalStore.bufferRevision,
                    focusRequestToken: focusRequestToken,
                    scrollToBottomToken: scrollToBottomToken,
                    clearScrollbackToken: clearScrollbackToken,
                    autoFocusOnAttach: false,
                    onFontSizeChanged: { _ in },
                    onToggleOptionAsMeta: {
                        appState.setTerminalOptionAsMeta(!appState.terminalOptionAsMeta)
                    },
                    onShowToast: onToast
                )
                .accessibilityIdentifier("macInspectorTerminal.canvas")

                if isScrolledUp && !appState.isLocked {
                    Button {
                        scrollToBottomToken &+= 1
                    } label: {
                        Image(systemName: "arrow.down")
                            .font(.system(size: 10, weight: .bold))
                            .foregroundStyle(.white)
                            .frame(width: 22, height: 22)
                            .background(MacTerminalTheme.accent.opacity(0.9), in: Circle())
                    }
                    .buttonStyle(.plain)
                    .padding(8)
                    .help("Scroll to latest output")
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(MacTerminalTheme.background)

            if showMacros && !appState.isLocked {
                MacTerminalMacroBarView(
                    macroStore: macroStore,
                    isLocked: appState.isLocked,
                    isDisabled: !terminalStore.canSendInput,
                    compact: true,
                    onTriggerMacro: { macro in
                        _ = terminalStore.sendInput(macro.effectiveSequence)
                        focusRequestToken &+= 1
                    },
                    onSendInterrupt: {
                        terminalStore.sendSignal(.sigint)
                        focusRequestToken &+= 1
                    },
                    onSendEscape: {
                        _ = terminalStore.sendInput("\u{1B}")
                        focusRequestToken &+= 1
                    },
                    onClearScrollback: {
                        clearScrollbackToken &+= 1
                        focusRequestToken &+= 1
                    },
                    onOpenEditor: {
                        showMacroEditor = true
                    }
                )
            }
        }
        .background(MacTerminalTheme.background)
        .sheet(isPresented: $showMacroEditor) {
            MacTerminalMacroEditorSheet(appState: appState, macroStore: macroStore) {
                showMacroEditor = false
                focusRequestToken &+= 1
            }
        }
        .onAppear {
            wireOSC52()
        }
        .onChange(of: appState.isLocked) { _, locked in
            if locked { showMacroEditor = false }
        }
        .onChange(of: appState.memoryWipeSequence) { _, _ in
            showMacroEditor = false
        }
    }

    private func wireOSC52() {
        terminalStore.onOSC52ClipboardWrite = { [weak appState] copiedText in
            guard let appState,
                  AppLockPolicy.allowsNativeTerminalClipboardWrite(isLocked: appState.isLocked) else {
                return
            }
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(copiedText, forType: .string)
            onToast(NativeToastPayload(kind: .clipboard, message: "Copied from terminal"))
        }
    }
}

// MARK: - Shared Helpers & Clickable URL / Commit-Hash Popover

@MainActor
private enum MacTerminalChromeHelpers {
    static func statusColor(for store: NativeTerminalStore) -> Color {
        if !store.isSessionAlive {
            return Color(white: 0.5)
        }
        switch store.connectionState {
        case .connected:
            return Color(red: 0x3F / 255.0, green: 0xB9 / 255.0, blue: 0x50 / 255.0)
        case .connecting, .reconnecting:
            return Color(red: 0xD2 / 255.0, green: 0x99 / 255.0, blue: 0x22 / 255.0)
        case .disconnected:
            return Color(red: 0xFF / 255.0, green: 0x7B / 255.0, blue: 0x72 / 255.0)
        }
    }

    static func statusNoticeText(for store: NativeTerminalStore) -> String? {
        if let fatal = store.fatalMessage { return fatal }
        if let err = store.errorMessage { return err }
        if !store.isSessionAlive {
            if let sig = store.exitSignal { return "Process terminated by signal \(sig)." }
            if let code = store.exitCode { return "Process exited with code \(code)." }
            return "Terminal session is not running."
        }
        if store.connectionState == .reconnecting {
            return "Reconnecting to terminal…"
        }
        if let trunc = store.truncationNotice { return trunc }
        return nil
    }
}

private struct MacTerminalTokensPopoverView: View {
    @ObservedObject var terminalStore: NativeTerminalStore
    let isLocked: Bool
    let onCopy: (String, String) -> Void

    private var tokens: [TerminalSelectableToken] {
        guard !isLocked else { return [] }
        let recent = terminalStore.engine.exportRecentPlainText(maxLines: 120, maxChars: 24 * 1024)
        return TerminalSelectableTokenDetector.detect(in: recent, maxTokens: 16)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("Detected URLs & Commits")
                    .font(.caption.weight(.semibold))
                Spacer()
                Text("⌘-click in terminal")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }

            let items = tokens
            if items.isEmpty {
                Text("No URLs or Git commit hashes found in recent output.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .padding(.vertical, 8)
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(items) { token in
                            HStack(spacing: 6) {
                                Button {
                                    let msg = token.kind == .url
                                        ? "Copied URL"
                                        : "Copied commit \(String(token.value.prefix(8)))"
                                    onCopy(token.value, msg)
                                } label: {
                                    HStack(spacing: 5) {
                                        Image(systemName: token.kind == .url ? "link" : "number")
                                            .font(.caption2.weight(.semibold))
                                            .foregroundStyle(token.kind == .url ? MacTerminalTheme.accent : .green)
                                        Text(token.value)
                                            .font(.system(size: 11, design: .monospaced))
                                            .lineLimit(1)
                                            .truncationMode(.middle)
                                            .frame(maxWidth: .infinity, alignment: .leading)
                                        Image(systemName: "doc.on.doc")
                                            .font(.caption2)
                                            .foregroundStyle(.secondary)
                                    }
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 5)
                                    .background(Color.secondary.opacity(0.10), in: RoundedRectangle(cornerRadius: 6))
                                }
                                .buttonStyle(.plain)
                                .help(token.kind == .url ? "Copy URL" : "Copy commit hash")

                                if token.kind == .url,
                                   let url = URL(string: token.value),
                                   let scheme = url.scheme?.lowercased(),
                                   (scheme == "http" || scheme == "https"),
                                   url.host != nil {
                                    Button {
                                        guard !isLocked,
                                              AppLockPolicy.allows(.externalNavigation, isLocked: isLocked) else {
                                            return
                                        }
                                        NSWorkspace.shared.open(url)
                                    } label: {
                                        Image(systemName: "arrow.up.right.square")
                                            .font(.caption)
                                    }
                                    .buttonStyle(.borderless)
                                    .help("Open URL in browser")
                                }
                            }
                        }
                    }
                }
                .frame(maxHeight: 240)
            }
        }
        .padding(12)
        .frame(width: 340)
    }
}
#endif
