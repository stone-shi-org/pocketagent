#if canImport(UIKit)
import CoreText
import PocketAgentCore
import SwiftUI
import UIKit

// MARK: - Native Terminal Dark Chrome Theme (`#0b0e13`)

public enum NativeTerminalTheme {
    public static let backgroundUIColor = UIColor(
        red: 0x0B / 255.0,
        green: 0x0E / 255.0,
        blue: 0x13 / 255.0,
        alpha: 1.0
    )
    public static let background = Color(
        red: 0x0B / 255.0,
        green: 0x0E / 255.0,
        blue: 0x13 / 255.0
    )
    public static let surfaceElevated = Color(
        red: 0x14 / 255.0,
        green: 0x19 / 255.0,
        blue: 0x22 / 255.0
    )
    public static let foregroundUIColor = UIColor(
        red: 0xE6 / 255.0,
        green: 0xED / 255.0,
        blue: 0xF3 / 255.0,
        alpha: 1.0
    )
    public static let foreground = Color(
        red: 0xE6 / 255.0,
        green: 0xED / 255.0,
        blue: 0xF3 / 255.0
    )
    public static let cursorUIColor = UIColor(
        red: 0x58 / 255.0,
        green: 0xA6 / 255.0,
        blue: 0xFF / 255.0,
        alpha: 1.0
    )
    public static let selectionTintUIColor = UIColor(
        red: 0x58 / 255.0,
        green: 0xA6 / 255.0,
        blue: 0xFF / 255.0,
        alpha: 1.0
    )
    public static let border = Color.white.opacity(0.12)
    public static let textDim = Color.white.opacity(0.64)

    public static func uiColor(from rgb: TerminalRGB, alpha: CGFloat = 1.0) -> UIColor {
        UIColor(
            red: CGFloat(rgb.redUnit),
            green: CGFloat(rgb.greenUnit),
            blue: CGFloat(rgb.blueUnit),
            alpha: alpha
        )
    }
}

// MARK: - Bundled Nerd Font Provider (JetBrainsMono Nerd Font Mono)

enum NativeTerminalFontProvider {
    private static let fontFileNames = [
        "JetBrainsMonoNerdFontMono-Regular",
        "JetBrainsMonoNerdFontMono-Bold",
        "JetBrainsMonoNerdFontMono-Italic",
        "JetBrainsMonoNerdFontMono-BoldItalic",
    ]

    private static let regularPostScriptName = "JetBrainsMonoNFM-Regular"
    private static let boldPostScriptName = "JetBrainsMonoNFM-Bold"
    private static let italicPostScriptName = "JetBrainsMonoNFM-Italic"
    private static let boldItalicPostScriptName = "JetBrainsMonoNFM-BoldItalic"

    private static let registrationDone: Void = {
        var bundles: [Bundle] = []
        #if SWIFT_PACKAGE
        bundles.append(Bundle.module)
        #endif
        bundles.append(Bundle.main)

        for name in fontFileNames {
            var fontURL: URL?
            for bundle in bundles {
                if let url = bundle.url(forResource: name, withExtension: "ttf", subdirectory: "TerminalFonts")
                    ?? bundle.url(forResource: name, withExtension: "ttf") {
                    fontURL = url
                    break
                }
            }
            if let fontURL {
                CTFontManagerRegisterFontsForURL(fontURL as CFURL, .process, nil)
            }
        }
    }()

    static var isUsingBundledFont: Bool {
        _ = registrationDone
        return UIFont(name: regularPostScriptName, size: 13) != nil
    }

    static func regular(size: CGFloat) -> UIFont {
        _ = registrationDone
        return UIFont(name: regularPostScriptName, size: size)
            ?? .monospacedSystemFont(ofSize: size, weight: .regular)
    }

    static func bold(size: CGFloat) -> UIFont {
        _ = registrationDone
        return UIFont(name: boldPostScriptName, size: size)
            ?? .monospacedSystemFont(ofSize: size, weight: .bold)
    }

    static func italic(size: CGFloat) -> UIFont {
        _ = registrationDone
        if let font = UIFont(name: italicPostScriptName, size: size) {
            return font
        }
        let base = regular(size: size)
        if let desc = base.fontDescriptor.withSymbolicTraits(.traitItalic) {
            return UIFont(descriptor: desc, size: size)
        }
        return base
    }

    static func boldItalic(size: CGFloat) -> UIFont {
        _ = registrationDone
        if let font = UIFont(name: boldItalicPostScriptName, size: size) {
            return font
        }
        let base = bold(size: size)
        if let desc = base.fontDescriptor.withSymbolicTraits([.traitBold, .traitItalic]) {
            return UIFont(descriptor: desc, size: size)
        }
        return base
    }
}

private struct NativeTerminalChromeModifier: ViewModifier {
    let isEmbeddedInInspector: Bool
    let isEmbeddedInWideFrame: Bool

    func body(content: Content) -> some View {
        if isEmbeddedInInspector || isEmbeddedInWideFrame {
            content
        } else {
            content
                .preferredColorScheme(.dark)
                .toolbar(.hidden, for: .navigationBar)
        }
    }
}

// MARK: - 120 Hz Native CoreText PTY Terminal View (PA-394)

/// Pure SwiftUI + CoreText 120 Hz PTY terminal view speaking directly to
/// `[/h/<hostId>]/api/ws?v=21` with zero `WKWebView` / `xterm.js` overhead (PA-394).
///
/// Features:
/// - Full `#0b0e13` dark chrome with automatic white status bar on full-screen views.
/// - `CADisplayLink`-paced 120 Hz CoreText rendering over a 5,000-line strictly memory-only
///   scrollback buffer with native `UIScrollView` inertial momentum.
/// - Pinch-to-zoom (`9...28 pt`, `TerminalPinchQuantizer`) with live `cols x rows` resize.
/// - Hardware keyboard pass-through (`Esc`, `Ctrl+C/D/Z/L/R`, arrows, `Tab`, `Meta` keys).
/// - Unified Batch 6B `TerminalMacroBarView` + 1-finger Touch Trackpad + soft key bar
///   hosted inside the native iOS keyboard `inputAccessoryView` (and docked cleanly when
///   the software keyboard is dismissed, zero WebView overlap).
/// - Native Touch Selection Mode (long-press or tap **Select**): freezes scrollback into a
///   native selectable `UITextView` with drag handles, magnifying loupe, and 1-tap URL /
///   commit-hash copy chips.
/// - Top toolbar: **Select**, **Pad**, **Diff**, **Wake**, **Web** (1-tap xterm.js fallback),
///   and **Stop** (explicit confirmation dialog).
public struct NativeTerminalView: View {
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    @ObservedObject public var terminalStore: NativeTerminalStore
    @ObservedObject public var macroStore: TerminalMacroStore
    @ObservedObject public var appLock: AppLockManager
    @ObservedObject private var keepAwake = KeepAwakeManager.shared
    @ObservedObject private var summaryManager = OnDeviceSummaryManager.shared

    public let profile: ServerProfile
    public let sessionID: String
    public let hostID: String?
    public let initialTitle: String
    public let agentDisplayName: String
    public let cwd: String?
    public let isLive: Bool
    public let adopted: Bool
    public let adoptTargetID: String?
    public let adoptSessionName: String?
    public let skipPermissionsEnabled: Bool
    public let onBack: (() -> Void)?
    public let onOpenWebFallback: (String) -> Void
    public let onOpenDiffViewer: (DiffViewerOpenRequest) -> Void
    public let onOpenFileBrowser: (FileBrowserOpenRequest) -> Void
    public let onOpenMacroEditor: () -> Void
    public let onSummarizeTerminalLog: ((String) -> Void)?
    public let onShowToast: (NativeToastPayload) -> Void
    public let onSessionStopped: () -> Void
    public let onSessionReattached: ((NativeTerminalSessionInfo) -> Void)?
    public let onShareRouteQR: ((RouteHandoffQRPayload, String, HostColorBadgeInfo?) -> Void)?
    public let isInspectorOpen: Bool
    public let onToggleInspector: (() -> Void)?
    public let isEmbeddedInInspector: Bool
    public let isEmbeddedInWideFrame: Bool
    public let shouldKeepConnectionOnDisappear: (() -> Bool)?
    public let externalToggleSelectToken: Int
    public let externalToggleTrackpadToken: Int
    public let externalSummarizeToken: Int
    public let onTrackpadActiveChanged: ((Bool) -> Void)?

    @State private var fontSizePt: Int
    @State private var isTrackpadEnabled: Bool = false
    @State private var trackpadMode: TerminalTrackpadScrollMode = .arrows
    @State private var isCtrlLatched: Bool = false
    @State private var isAltLatched: Bool = false
    @State private var isWakeLeaseActive: Bool = false
    @State private var wakeLeaseOwnerID = UUID()
    @State private var isKeyboardVisible: Bool = false
    @State private var isInputFocused: Bool = false
    @State private var containerWidth: CGFloat = 0
    @State private var isScrolledUp: Bool = false
    @State private var focusRequestToken: Int = 0
    @State private var dismissKeyboardToken: Int = 0
    @State private var scrollToBottomToken: Int = 0
    @State private var confirmingStop: Bool = false
    @State private var showMoreKeys: Bool = false

    private let fontPrefStore = NativeTerminalFontPreferenceStore()

    public init(
        terminalStore: NativeTerminalStore,
        macroStore: TerminalMacroStore = .shared,
        appLock: AppLockManager,
        profile: ServerProfile,
        sessionID: String,
        hostID: String?,
        initialTitle: String,
        agentDisplayName: String = "Shell",
        cwd: String? = nil,
        isLive: Bool = true,
        adopted: Bool = false,
        adoptTargetID: String? = nil,
        adoptSessionName: String? = nil,
        skipPermissionsEnabled: Bool = false,
        onBack: (() -> Void)? = nil,
        onOpenWebFallback: @escaping (String) -> Void,
        onOpenDiffViewer: @escaping (DiffViewerOpenRequest) -> Void,
        onOpenFileBrowser: @escaping (FileBrowserOpenRequest) -> Void,
        onOpenMacroEditor: @escaping () -> Void,
        onSummarizeTerminalLog: ((String) -> Void)? = nil,
        onShowToast: @escaping (NativeToastPayload) -> Void,
        onSessionStopped: @escaping () -> Void = {},
        onSessionReattached: ((NativeTerminalSessionInfo) -> Void)? = nil,
        onShareRouteQR: ((RouteHandoffQRPayload, String, HostColorBadgeInfo?) -> Void)? = nil,
        isInspectorOpen: Bool = false,
        onToggleInspector: (() -> Void)? = nil,
        isEmbeddedInInspector: Bool = false,
        isEmbeddedInWideFrame: Bool = false,
        shouldKeepConnectionOnDisappear: (() -> Bool)? = nil,
        externalToggleSelectToken: Int = 0,
        externalToggleTrackpadToken: Int = 0,
        externalSummarizeToken: Int = 0,
        onTrackpadActiveChanged: ((Bool) -> Void)? = nil
    ) {
        self.terminalStore = terminalStore
        self.macroStore = macroStore
        self.appLock = appLock
        self.profile = profile
        self.sessionID = sessionID
        self.hostID = hostID
        self.initialTitle = initialTitle
        self.agentDisplayName = agentDisplayName
        self.cwd = cwd
        self.isLive = isLive
        self.adopted = adopted
        self.adoptTargetID = adoptTargetID
        self.adoptSessionName = adoptSessionName
        self.skipPermissionsEnabled = skipPermissionsEnabled
        self.onBack = onBack
        self.onOpenWebFallback = onOpenWebFallback
        self.onOpenDiffViewer = onOpenDiffViewer
        self.onOpenFileBrowser = onOpenFileBrowser
        self.onOpenMacroEditor = onOpenMacroEditor
        self.onSummarizeTerminalLog = onSummarizeTerminalLog
        self.onShowToast = onShowToast
        self.onSessionStopped = onSessionStopped
        self.onSessionReattached = onSessionReattached
        self.onShareRouteQR = onShareRouteQR
        self.isInspectorOpen = isInspectorOpen
        self.onToggleInspector = onToggleInspector
        self.isEmbeddedInInspector = isEmbeddedInInspector
        self.isEmbeddedInWideFrame = isEmbeddedInWideFrame
        self.shouldKeepConnectionOnDisappear = shouldKeepConnectionOnDisappear
        self.externalToggleSelectToken = externalToggleSelectToken
        self.externalToggleTrackpadToken = externalToggleTrackpadToken
        self.externalSummarizeToken = externalSummarizeToken
        self.onTrackpadActiveChanged = onTrackpadActiveChanged
        let isPad = UIDevice.current.userInterfaceIdiom == .pad
        _fontSizePt = State(initialValue: NativeTerminalFontPreferenceStore().loadFontSize(isPad: isPad))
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

    private var fileBrowserRequest: FileBrowserOpenRequest? {
        guard NativeChromeValidator.isValidOpaqueID(sessionID) else { return nil }
        let safeHost = hostID.flatMap { NativeChromeValidator.isValidOpaqueID($0) ? $0 : nil }
        let resolvedCwd = terminalStore.cwd.isEmpty ? cwd : terminalStore.cwd
        return FileBrowserOpenRequest(
            source: .session(
                sessionID: sessionID,
                hostID: safeHost,
                title: terminalStore.title,
                cwd: resolvedCwd,
                transport: .terminal
            )
        )
    }

    public var body: some View {
        VStack(spacing: 0) {
            if !isEmbeddedInWideFrame {
                topToolbar
            }

            if terminalStore.skipPermissionsEnabled {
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
                .accessibilityIdentifier("nativeTerminal.skipPermissionsBanner")
            }

            if terminalStore.adopted && !terminalStore.takeOverAdoptedSize {
                HStack(spacing: 8) {
                    Image(systemName: "rectangle.on.rectangle")
                        .font(.caption2)
                        .foregroundStyle(NativeTerminalTheme.textDim)
                    Text("Mirrored tmux pane (\(terminalStore.cols)×\(terminalStore.rows))")
                        .font(.caption2)
                        .foregroundStyle(NativeTerminalTheme.textDim)
                    Spacer()
                    Button("Fit Screen") {
                        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                        terminalStore.enableAdoptedSizeTakeOver()
                    }
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(Color(red: 0x58 / 255.0, green: 0xA6 / 255.0, blue: 0xFF / 255.0))
                    .accessibilityIdentifier("nativeTerminal.fitAdoptedButton")
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 5)
                .background(NativeTerminalTheme.surfaceElevated)
                .overlay(alignment: .bottom) {
                    Rectangle().fill(NativeTerminalTheme.border).frame(height: 0.5)
                }
            }

            if let bannerText = statusNoticeText {
                statusNoticeBar(bannerText)
            }

            // Main CoreText canvas + optional Native Touch Selection Mode overlay
            ZStack {
                CoreTextTerminalRepresentable(
                    store: terminalStore,
                    macroStore: macroStore,
                    colorBadge: colorBadge,
                    fontSizePt: $fontSizePt,
                    isTrackpadEnabled: $isTrackpadEnabled,
                    trackpadMode: $trackpadMode,
                    isCtrlLatched: $isCtrlLatched,
                    isAltLatched: $isAltLatched,
                    isScrolledUp: $isScrolledUp,
                    isInputFocused: $isInputFocused,
                    isLocked: appLock.isLocked,
                    focusRequestToken: focusRequestToken,
                    dismissKeyboardToken: dismissKeyboardToken,
                    scrollToBottomToken: scrollToBottomToken,
                    onFontSizeChanged: { newSize in
                        fontPrefStore.saveFontSize(newSize)
                    },
                    onEnterSelectionMode: {
                        enterSelectionMode()
                    },
                    onTriggerMacro: { macro in
                        triggerMacro(macro)
                    },
                    onOpenMacroEditor: {
                        onOpenMacroEditor()
                    },
                    onOpenFileBrowser: {
                        if let req = fileBrowserRequest {
                            onOpenFileBrowser(req)
                        }
                    },
                    onSummarizeTerminalLog: onSummarizeTerminalLog == nil ? nil : {
                        summarizeTerminalLog()
                    },
                    onPasteFromClipboard: {
                        pasteClipboard()
                    },
                    onShowToast: { toast in
                        onShowToast(toast)
                    }
                )
                .opacity(terminalStore.isSelectionModeActive ? 0.01 : 1)
                .allowsHitTesting(!terminalStore.isSelectionModeActive && !appLock.isLocked)
                .accessibilityIdentifier("nativeTerminal.canvas")

                // Subtle floating indicators when scrolled up or in 1-finger trackpad mode
                if !terminalStore.isSelectionModeActive && !appLock.isLocked {
                    VStack {
                        if isTrackpadEnabled {
                            HStack(spacing: 6) {
                                Image(systemName: "hand.draw.fill")
                                    .font(.caption2)
                                Text("Trackpad · \(trackpadMode.shortLabel)")
                                    .font(.caption2.weight(.semibold))
                                Button("Switch") {
                                    HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                                    trackpadMode = (trackpadMode == .arrows) ? .tmuxScroll : .arrows
                                }
                                .font(.caption2.weight(.bold))
                                .foregroundStyle(Color(red: 0x79 / 255.0, green: 0xC0 / 255.0, blue: 0xFF / 255.0))
                                Button {
                                    HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                                    isTrackpadEnabled = false
                                } label: {
                                    Image(systemName: "xmark.circle.fill")
                                        .font(.caption)
                                        .foregroundStyle(Color.white.opacity(0.75))
                                }
                                .accessibilityLabel("Disable touch trackpad")
                            }
                            .foregroundStyle(.white)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                            .background(Color(red: 0x16 / 255.0, green: 0x22 / 255.0, blue: 0x36 / 255.0).opacity(0.92), in: Capsule())
                            .overlay(Capsule().stroke(Color(red: 0x58 / 255.0, green: 0xA6 / 255.0, blue: 0xFF / 255.0).opacity(0.5), lineWidth: 0.75))
                            .padding(.top, 8)
                            .accessibilityIdentifier("nativeTerminal.trackpadBadge")
                        }

                        Spacer()

                        if isScrolledUp {
                            HStack {
                                Spacer()
                                Button {
                                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                                    scrollToBottomToken &+= 1
                                } label: {
                                    HStack(spacing: 4) {
                                        Image(systemName: "arrow.down")
                                            .font(.caption2.weight(.bold))
                                        Text("Latest")
                                            .font(.caption2.weight(.semibold))
                                    }
                                    .foregroundStyle(.white)
                                    .padding(.horizontal, 11)
                                    .padding(.vertical, 7)
                                    .background(PocketTheme.accent.opacity(0.9), in: Capsule())
                                    .shadow(color: .black.opacity(0.45), radius: 6, y: 2)
                                }
                                .buttonStyle(.plain)
                                .padding(.trailing, 12)
                                .padding(.bottom, 10)
                                .accessibilityIdentifier("nativeTerminal.jumpToBottomButton")
                            }
                        }
                    }
                }

                // Native Touch Selection Mode overlay (frozen scrollback + native UITextView loupe/handles)
                if terminalStore.isSelectionModeActive,
                   let snapshot = terminalStore.frozenSelectionSnapshot,
                   !appLock.isLocked {
                    NativeTerminalSelectionOverlayView(
                        snapshot: snapshot,
                        fontSizePt: fontSizePt,
                        isLocked: appLock.isLocked,
                        onCopyText: { copied, label in
                            guard AppLockPolicy.allowsNativeTerminalClipboardWrite(isLocked: appLock.isLocked) else { return }
                            UIPasteboard.general.string = copied
                            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                            onShowToast(NativeToastPayload(kind: .clipboard, message: label))
                        },
                        onDone: {
                            HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                            terminalStore.exitSelectionMode()
                        }
                    )
                    .transition(.opacity)
                    .zIndex(20)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(NativeTerminalTheme.background)

            // Docked bottom bar (Macro Strip + Native Key Bar) shown only when `TerminalKeyInputView`
            // is NOT first responder (otherwise UIKit already renders `inputAccessoryView` for both
            // software and hardware keyboards, preventing any stacked duplicate bar).
            if !isKeyboardVisible && !isInputFocused && !terminalStore.isSelectionModeActive && !appLock.isLocked {
                VStack(spacing: 0) {
                    TerminalMacroBarView(
                        macroStore: macroStore,
                        colorBadge: colorBadge,
                        isTrackpadEnabled: isTrackpadEnabled,
                        trackpadMode: trackpadMode,
                        isLocked: appLock.isLocked,
                        onToggleTrackpad: {
                            isTrackpadEnabled.toggle()
                        },
                        onToggleTrackpadMode: {
                            trackpadMode = (trackpadMode == .arrows) ? .tmuxScroll : .arrows
                        },
                        onTriggerMacro: { macro in
                            triggerMacro(macro)
                        },
                        onOpenEditor: {
                            onOpenMacroEditor()
                        },
                        onOpenFileBrowser: fileBrowserRequest == nil ? nil : {
                            if let req = fileBrowserRequest {
                                onOpenFileBrowser(req)
                            }
                        },
                        onSummarizeTerminalLog: onSummarizeTerminalLog == nil ? nil : {
                            summarizeTerminalLog()
                        }
                    )

                    NativeTerminalKeyBarView(
                        isCtrlLatched: isCtrlLatched,
                        isAltLatched: isAltLatched,
                        showMore: $showMoreKeys,
                        isKeyboardVisible: false,
                        isDisabled: appLock.isLocked || !terminalStore.canSendInput,
                        isLocked: appLock.isLocked,
                        onSendSequence: { seq in
                            sendKeyBarSequence(seq)
                        },
                        onToggleCtrl: {
                            isCtrlLatched.toggle()
                        },
                        onToggleAlt: {
                            isAltLatched.toggle()
                        },
                        onPaste: {
                            pasteClipboard()
                        },
                        onToggleKeyboard: {
                            focusRequestToken &+= 1
                        }
                    )
                }
                .background(NativeTerminalTheme.background)
                .accessibilityIdentifier("nativeTerminal.dockedAccessoryBar")
            }
        }
        .background(
            ZStack {
                NativeTerminalTheme.background.ignoresSafeArea()
                GeometryReader { proxy in
                    Color.clear
                        .onAppear { containerWidth = proxy.size.width }
                        .onChange(of: proxy.size.width) { _, w in containerWidth = w }
                }
            }
        )
        .modifier(NativeTerminalChromeModifier(
            isEmbeddedInInspector: isEmbeddedInInspector,
            isEmbeddedInWideFrame: isEmbeddedInWideFrame
        ))
        .onChange(of: externalToggleSelectToken) { _, _ in
            guard !appLock.isLocked else { return }
            if terminalStore.isSelectionModeActive {
                HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                terminalStore.exitSelectionMode()
            } else {
                enterSelectionMode()
            }
        }
        .onChange(of: externalToggleTrackpadToken) { _, _ in
            guard AppLockPolicy.allowsTerminalTrackpad(isLocked: appLock.isLocked) else { return }
            HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
            isTrackpadEnabled.toggle()
        }
        .onChange(of: externalSummarizeToken) { _, _ in
            guard !appLock.isLocked else { return }
            summarizeTerminalLog()
        }
        .onChange(of: isTrackpadEnabled) { _, active in
            onTrackpadActiveChanged?(active)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("nativeTerminal.root")
        .confirmationDialog(
            terminalStore.adopted
                ? "Detach from tmux session \"\(terminalStore.title)\"?"
                : "Stop terminal \"\(terminalStore.title)\"?",
            isPresented: $confirmingStop,
            titleVisibility: .visible
        ) {
            Button(terminalStore.adopted ? "Detach" : "Stop Session", role: .destructive) {
                HapticsManager.shared.trigger(.warning, isLocked: appLock.isLocked)
                Task {
                    let stopped = await terminalStore.stopActiveSession()
                    if stopped {
                        onSessionStopped()
                    }
                }
            }
            .accessibilityIdentifier("nativeTerminal.confirmStopButton")
            Button("Cancel", role: .cancel) {}
        } message: {
            Text(
                terminalStore.adopted
                    ? "The underlying tmux pane will stay alive on the host so you can re-attach later."
                    : "The running shell process will be terminated. Conversation history stays saved."
            )
        }
        .alert(
            "Recreate tmux session",
            isPresented: Binding(
                get: { terminalStore.recreatePrompt != nil && !appLock.isLocked },
                set: { if !$0 { terminalStore.dismissRecreatePrompt() } }
            )
        ) {
            Button("Recreate & Attach") {
                HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                Task {
                    if let created = await terminalStore.recreateAndAttachAdoptedSession() {
                        onSessionReattached?(created)
                    }
                }
            }
            .accessibilityIdentifier("nativeTerminal.confirmRecreateButton")
            Button("Cancel", role: .cancel) {
                terminalStore.dismissRecreatePrompt()
            }
        } message: {
            if let prompt = terminalStore.recreatePrompt {
                Text("The tmux session \"\(prompt.sessionName)\" is no longer running on this host. Recreate it in \(prompt.displayLocation) and attach?")
            }
        }
        .onAppear {
            attachIfUnlocked()
        }
        .onChange(of: ObjectIdentifier(terminalStore)) { _, _ in
            attachIfUnlocked()
        }
        .onChange(of: profile.id) { _, _ in
            attachIfUnlocked()
        }
        .onChange(of: sessionID) { _, _ in
            attachIfUnlocked()
        }
        .onChange(of: hostID) { _, _ in
            attachIfUnlocked()
        }
        .onChange(of: appLock.isLocked) { _, locked in
            if locked {
                confirmingStop = false
                isTrackpadEnabled = false
                isCtrlLatched = false
                isAltLatched = false
                releaseWakeLease()
                terminalStore.disconnectAndWipe()
            } else {
                attachIfUnlocked()
            }
        }
        .onDisappear {
            releaseWakeLease()
            isTrackpadEnabled = false
            isCtrlLatched = false
            isAltLatched = false
            // Keep the live WebSocket and scrollback intact when the terminal belongs to an
            // active pooled tab (switching tabs or swapping wide <-> narrow on iPad) or a
            // rotating paired inspector pane. Real close, LRU eviction, App Lock, logout,
            // server switch, and server delete wipe unconditionally.
            let keepConnection = !appLock.isLocked
                && AppLockPolicy.allowsNativeTerminalPresentation(isLocked: appLock.isLocked)
                && (shouldKeepConnectionOnDisappear?() ?? false)
            if !keepConnection {
                terminalStore.disconnectAndWipeIfMatching(
                    profileID: profile.id,
                    sessionID: sessionID,
                    hostID: hostID
                )
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in
            isKeyboardVisible = true
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
            isKeyboardVisible = false
        }
    }

    // MARK: - Top Toolbar (Pad / Diff / Wake / Web Fallback / Stop + Select)

    @ViewBuilder
    private var topToolbar: some View {
        let isCompact = horizontalSizeClass == .compact
        let useTwoRowLayout = isCompact || (containerWidth > 0 && containerWidth < 700)
        let isTightPhone = isCompact || (containerWidth > 0 && containerWidth < 430)

        VStack(spacing: 0) {
            if useTwoRowLayout {
                // Row 1: Back (on compact) + Title + Status + Grid Size + QR
                HStack(spacing: 6) {
                    if let onBack {
                        Button {
                            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                            onBack()
                        } label: {
                            HStack(spacing: 3) {
                                Image(systemName: "chevron.left")
                                    .font(.caption.weight(.bold))
                                Text("Home")
                                    .font(.caption.weight(.semibold))
                            }
                            .foregroundStyle(Color(red: 0x79 / 255.0, green: 0xC0 / 255.0, blue: 0xFF / 255.0))
                            .padding(.horizontal, 8)
                            .padding(.vertical, 5)
                            .background(Color.white.opacity(0.09), in: Capsule())
                            .fixedSize(horizontal: true, vertical: false)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("nativeTerminal.backButton")
                    }

                    titleAndStatusBlock

                    Spacer(minLength: 4)

                    Text("\(terminalStore.cols)×\(terminalStore.rows) · \(fontSizePt)pt")
                        .font(.system(size: 10, weight: .medium, design: .monospaced))
                        .foregroundStyle(NativeTerminalTheme.textDim)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                        .accessibilityIdentifier("nativeTerminal.gridSizeBadge")

                    shareQRButton
                }
                .padding(.horizontal, 10)
                .frame(height: 36)

                // Row 2: All primary action pills fit cleanly on 390–402pt iPhone & 500pt iPad Portrait
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: isTightPhone ? 4 : 6) {
                        primaryToolbarActionButtons(compactPadding: isTightPhone)
                    }
                    .padding(.horizontal, isTightPhone ? 8 : 10)
                }
                .frame(height: 36)
            } else {
                // Single crisp 44pt toolbar on iPad Landscape (>= 700pt detail pane)
                HStack(spacing: 8) {
                    titleAndStatusBlock

                    Text("\(terminalStore.cols)×\(terminalStore.rows) · \(fontSizePt)pt")
                        .font(.system(size: 11, weight: .medium, design: .monospaced))
                        .foregroundStyle(NativeTerminalTheme.textDim)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(Color.white.opacity(0.07), in: Capsule())
                        .fixedSize(horizontal: true, vertical: false)
                        .accessibilityIdentifier("nativeTerminal.gridSizeBadge")

                    Spacer(minLength: 6)

                    HStack(spacing: 6) {
                        primaryToolbarActionButtons(compactPadding: false)
                        shareQRButton
                    }
                    .fixedSize(horizontal: true, vertical: false)
                }
                .padding(.horizontal, 12)
                .frame(height: 44)
            }
        }
        .background(NativeTerminalTheme.background)
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(NativeTerminalTheme.border)
                .frame(height: 0.5)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("nativeTerminal.toolbar")
    }

    private var titleAndStatusBlock: some View {
        HStack(spacing: 6) {
            Circle()
                .fill(connectionStatusColor)
                .frame(width: 8, height: 8)
                .accessibilityLabel(terminalStore.connectionState.displayLabel)

            Text(terminalStore.title)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(NativeTerminalTheme.foreground)
                .lineLimit(1)
                .truncationMode(.tail)
                .layoutPriority(-1)

            if let badge = colorBadge {
                HostColorBadgePill(badge: badge, isDarkSurface: true, compact: true)
                    .fixedSize(horizontal: true, vertical: false)
                    .accessibilityIdentifier("nativeTerminal.hostColorBadge")
            }
        }
    }

    @ViewBuilder
    private var shareQRButton: some View {
        if let onShareRouteQR,
           case .success(let qrPayload) = RouteHandoffQRBuilder.build(
               profile: profile,
               hashRoute: sessionHashRoute
           ) {
            Button {
                guard AppLockPolicy.allowsRouteHandoffQR(isLocked: appLock.isLocked) else { return }
                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                onShareRouteQR(qrPayload, profile.name, colorBadge)
            } label: {
                Image(systemName: "qrcode")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(Color.white.opacity(0.82))
                    .frame(width: 26, height: 26)
                    .background(Color.white.opacity(0.09), in: Capsule())
            }
            .buttonStyle(.plain)
            .disabled(appLock.isLocked)
            .accessibilityLabel("Share View as QR")
            .accessibilityIdentifier("nativeTerminal.shareQRButton")
        }
    }

    @ViewBuilder
    private func primaryToolbarActionButtons(compactPadding: Bool) -> some View {
        // Select (Native Touch Selection Mode)
        toolbarPillButton(
            title: terminalStore.isSelectionModeActive ? "Done" : "Select",
            systemImage: terminalStore.isSelectionModeActive ? "checkmark.circle.fill" : "selection.pin.in.out",
            isActive: terminalStore.isSelectionModeActive,
            tint: Color(red: 0x58 / 255.0, green: 0xA6 / 255.0, blue: 0xFF / 255.0),
            compactPadding: compactPadding,
            identifier: "nativeTerminal.selectButton"
        ) {
            if terminalStore.isSelectionModeActive {
                HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                terminalStore.exitSelectionMode()
            } else {
                enterSelectionMode()
            }
        }

        // Pad (1-finger Touch Trackpad)
        toolbarPillButton(
            title: isTrackpadEnabled ? "Pad" : "Pad",
            systemImage: isTrackpadEnabled ? "hand.draw.fill" : "hand.draw",
            isActive: isTrackpadEnabled,
            tint: PocketTheme.accent,
            compactPadding: compactPadding,
            identifier: "nativeTerminal.padButton"
        ) {
            guard AppLockPolicy.allowsTerminalTrackpad(isLocked: appLock.isLocked) else { return }
            HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
            isTrackpadEnabled.toggle()
        }

        // Inspector Split Pane Toggle (PA-401, Cmd+Opt+I)
        if let onToggleInspector {
            toolbarPillButton(
                title: "Inspector",
                systemImage: isInspectorOpen ? "sidebar.right" : "sidebar.trailing",
                isActive: isInspectorOpen,
                tint: PocketTheme.accent,
                compactPadding: compactPadding,
                identifier: "nativeTerminal.toggleInspectorButton"
            ) {
                guard AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked: appLock.isLocked) else { return }
                HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                onToggleInspector()
            }
            .keyboardShortcut("i", modifiers: [.command, .option])
        }

        // Diff (NativeDiffViewerView)
        if let diffReq = diffViewerRequest {
            toolbarPillButton(
                title: "Diff",
                systemImage: "doc.text.magnifyingglass",
                isActive: false,
                tint: .white,
                compactPadding: compactPadding,
                identifier: "nativeTerminal.diffButton"
            ) {
                guard AppLockPolicy.allowsDiffViewerPresentation(isLocked: appLock.isLocked) else { return }
                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                onOpenDiffViewer(diffReq)
            }
        }

        // Wake (Keep Awake lease)
        toolbarPillButton(
            title: "Wake",
            systemImage: isWakeLeaseActive ? "sun.max.fill" : "sun.max",
            isActive: isWakeLeaseActive,
            tint: Color(red: 0xE3 / 255.0, green: 0xB3 / 255.0, blue: 0x41 / 255.0),
            compactPadding: compactPadding,
            identifier: "nativeTerminal.wakeButton"
        ) {
            guard !appLock.isLocked else { return }
            HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
            isWakeLeaseActive.toggle()
            keepAwake.setNativeLease(isWakeLeaseActive, for: wakeLeaseOwnerID)
            onShowToast(NativeToastPayload(
                kind: .info,
                message: isWakeLeaseActive ? "Screen will stay awake" : "Keep Awake off"
            ))
        }

        // Web Fallback (1-tap switch to WebView xterm.js)
        toolbarPillButton(
            title: "Web",
            systemImage: "safari",
            isActive: false,
            tint: .white,
            compactPadding: compactPadding,
            identifier: "nativeTerminal.webFallbackButton"
        ) {
            guard !appLock.isLocked else { return }
            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
            dismissKeyboardToken &+= 1
            onOpenWebFallback(sessionHashRoute)
        }

        // Detach (adopted tmux) / Stop (explicit confirm dialog) or Re-attach (dead adopted tmux)
        if terminalStore.isSessionAlive {
            Button {
                guard !appLock.isLocked else { return }
                HapticsManager.shared.trigger(.warning, isLocked: appLock.isLocked)
                confirmingStop = true
            } label: {
                HStack(spacing: compactPadding ? 2.5 : 3) {
                    Image(systemName: terminalStore.adopted ? "rectangle.portrait.and.arrow.right" : "stop.circle.fill")
                        .font(.system(size: compactPadding ? 10 : 11, weight: .semibold))
                    Text(terminalStore.adopted ? "Detach" : "Stop")
                        .font(.system(size: compactPadding ? 10.5 : 11, weight: .semibold))
                        .lineLimit(1)
                }
                .foregroundStyle(Color(red: 0xFF / 255.0, green: 0x7B / 255.0, blue: 0x72 / 255.0))
                .padding(.horizontal, compactPadding ? 6 : 9)
                .padding(.vertical, 5)
                .background(Color(red: 0xFF / 255.0, green: 0x7B / 255.0, blue: 0x72 / 255.0).opacity(0.16), in: Capsule())
                .overlay(
                    Capsule().stroke(Color(red: 0xFF / 255.0, green: 0x7B / 255.0, blue: 0x72 / 255.0).opacity(0.35), lineWidth: 0.5)
                )
                .fixedSize(horizontal: true, vertical: false)
            }
            .buttonStyle(.plain)
            .disabled(appLock.isLocked || terminalStore.isStopping)
            .pocketPointerEffect(.highlight, in: Capsule())
            .accessibilityLabel(terminalStore.adopted ? "Detach from tmux session" : "Stop terminal session")
            .accessibilityIdentifier("nativeTerminal.stopButton")
        } else if let targetID = terminalStore.adoptTargetID, !targetID.isEmpty {
            Button {
                triggerReattach()
            } label: {
                HStack(spacing: compactPadding ? 2.5 : 3) {
                    Image(systemName: "arrow.triangle.2.circlepath")
                        .font(.system(size: compactPadding ? 10 : 11, weight: .semibold))
                    Text(terminalStore.isReattaching ? "Re-attaching…" : "Re-attach")
                        .font(.system(size: compactPadding ? 10.5 : 11, weight: .semibold))
                        .lineLimit(1)
                }
                .foregroundStyle(Color(red: 0x79 / 255.0, green: 0xC0 / 255.0, blue: 0xFF / 255.0))
                .padding(.horizontal, compactPadding ? 6 : 9)
                .padding(.vertical, 5)
                .background(Color(red: 0x58 / 255.0, green: 0xA6 / 255.0, blue: 0xFF / 255.0).opacity(0.18), in: Capsule())
                .overlay(
                    Capsule().stroke(Color(red: 0x58 / 255.0, green: 0xA6 / 255.0, blue: 0xFF / 255.0).opacity(0.45), lineWidth: 0.5)
                )
                .fixedSize(horizontal: true, vertical: false)
            }
            .buttonStyle(.plain)
            .disabled(appLock.isLocked || terminalStore.isReattaching)
            .pocketPointerEffect(.highlight, in: Capsule())
            .accessibilityLabel("Re-attach to tmux session")
            .accessibilityIdentifier("nativeTerminal.reattachButton")
        }
    }

    private func toolbarPillButton(
        title: String,
        systemImage: String,
        isActive: Bool,
        tint: Color,
        compactPadding: Bool = false,
        identifier: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: compactPadding ? 2.5 : 3) {
                Image(systemName: systemImage)
                    .font(.system(size: compactPadding ? 10 : 11, weight: .semibold))
                Text(title)
                    .font(.system(size: compactPadding ? 10.5 : 11, weight: .semibold))
                    .lineLimit(1)
            }
            .foregroundStyle(isActive ? Color.white : Color.white.opacity(0.88))
            .padding(.horizontal, compactPadding ? 6 : 9)
            .padding(.vertical, 5)
            .background(
                isActive ? tint.opacity(0.85) : Color.white.opacity(0.10),
                in: Capsule()
            )
            .overlay(
                Capsule().stroke(
                    isActive ? tint : Color.white.opacity(0.14),
                    lineWidth: 0.5
                )
            )
            .fixedSize(horizontal: true, vertical: false)
        }
        .buttonStyle(.plain)
        .disabled(appLock.isLocked)
        .pocketPointerEffect(.highlight, in: Capsule())
        .accessibilityIdentifier(identifier)
    }

    private var connectionStatusColor: Color {
        if !terminalStore.isSessionAlive {
            return Color(white: 0.5)
        }
        switch terminalStore.connectionState {
        case .connected:
            return Color(red: 0x3F / 255.0, green: 0xB9 / 255.0, blue: 0x50 / 255.0)
        case .connecting, .reconnecting:
            return Color(red: 0xD2 / 255.0, green: 0x99 / 255.0, blue: 0x22 / 255.0)
        case .disconnected:
            return Color(red: 0xFF / 255.0, green: 0x7B / 255.0, blue: 0x72 / 255.0)
        }
    }

    private var statusNoticeText: String? {
        if let fatal = terminalStore.fatalMessage {
            return fatal
        }
        if let err = terminalStore.errorMessage {
            return err
        }
        if !terminalStore.isSessionAlive {
            if let sig = terminalStore.exitSignal {
                return "Process terminated by signal \(sig)."
            }
            if let code = terminalStore.exitCode {
                return "Process exited with code \(code)."
            }
            return "Terminal session is not running."
        }
        switch terminalStore.connectionState {
        case .reconnecting:
            return "Reconnecting to terminal…"
        case .connecting where isEmbeddedInWideFrame:
            return "Connecting to terminal…"
        case .disconnected where isEmbeddedInWideFrame:
            return "Disconnected from terminal."
        case .connecting, .connected, .disconnected:
            break
        }
        if let trunc = terminalStore.truncationNotice {
            return trunc
        }
        return nil
    }

    private func statusNoticeBar(_ text: String) -> some View {
        let isPendingConnection = terminalStore.fatalMessage == nil
            && terminalStore.errorMessage == nil
            && terminalStore.isSessionAlive
            && (terminalStore.connectionState == .connecting || terminalStore.connectionState == .reconnecting)
        return HStack(spacing: 8) {
            if isPendingConnection {
                ProgressView()
                    .controlSize(.mini)
                    .tint(Color(red: 0xD2 / 255.0, green: 0x99 / 255.0, blue: 0x22 / 255.0))
            } else {
                Image(systemName: terminalStore.fatalMessage != nil ? "exclamationmark.triangle.fill" : "info.circle")
                    .font(.caption2)
                    .foregroundStyle(
                        terminalStore.fatalMessage != nil
                            ? Color(red: 0xFF / 255.0, green: 0x7B / 255.0, blue: 0x72 / 255.0)
                            : Color(red: 0xD2 / 255.0, green: 0x99 / 255.0, blue: 0x22 / 255.0)
                    )
            }
            Text(text)
                .font(.caption2)
                .foregroundStyle(NativeTerminalTheme.foreground.opacity(0.9))
                .lineLimit(2)
            Spacer(minLength: 4)
            if terminalStore.connectionState != .connected && terminalStore.isSessionAlive && terminalStore.fatalMessage == nil {
                Button("Reconnect") {
                    terminalStore.reconnectNow()
                }
                .font(.caption2.weight(.semibold))
                .foregroundStyle(Color(red: 0x58 / 255.0, green: 0xA6 / 255.0, blue: 0xFF / 255.0))
                .padding(.horizontal, 6)
                .frame(minHeight: isEmbeddedInWideFrame ? 32 : 20)
                .contentShape(Rectangle())
                .accessibilityIdentifier("nativeTerminal.reconnectButton")
            }
            if !terminalStore.isSessionAlive,
               let targetID = terminalStore.adoptTargetID,
               !targetID.isEmpty {
                Button(terminalStore.isReattaching ? "Re-attaching…" : "Re-attach") {
                    triggerReattach()
                }
                .font(.caption2.weight(.semibold))
                .foregroundStyle(Color(red: 0x58 / 255.0, green: 0xA6 / 255.0, blue: 0xFF / 255.0))
                .disabled(appLock.isLocked || terminalStore.isReattaching)
                .padding(.horizontal, 6)
                .frame(minHeight: isEmbeddedInWideFrame ? 32 : 20)
                .contentShape(Rectangle())
                .accessibilityIdentifier("nativeTerminal.noticeReattachButton")
            }
            if terminalStore.fatalMessage != nil {
                Button("Web Terminal") {
                    onOpenWebFallback(sessionHashRoute)
                }
                .font(.caption2.weight(.semibold))
                .foregroundStyle(Color(red: 0x58 / 255.0, green: 0xA6 / 255.0, blue: 0xFF / 255.0))
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(NativeTerminalTheme.surfaceElevated)
        .overlay(alignment: .bottom) {
            Rectangle().fill(NativeTerminalTheme.border).frame(height: 0.5)
        }
        .accessibilityIdentifier("nativeTerminal.noticeBar")
    }

    // MARK: - Actions

    private func attachIfUnlocked() {
        guard !appLock.isLocked,
              AppLockPolicy.allowsNativeTerminalPresentation(isLocked: appLock.isLocked) else {
            terminalStore.disconnectAndWipe()
            return
        }
        terminalStore.onOSC52ClipboardWrite = { [weak appLock] copiedText in
            guard let appLock,
                  AppLockPolicy.allowsNativeTerminalClipboardWrite(isLocked: appLock.isLocked) else {
                return
            }
            // Write to pasteboard without ever logging `copiedText`.
            UIPasteboard.general.string = copiedText
            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
            onShowToast(NativeToastPayload(kind: .clipboard, message: "Copied from terminal"))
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
            adoptTargetID: adoptTargetID,
            adoptSessionName: adoptSessionName,
            skipPermissionsEnabled: skipPermissionsEnabled
        )
    }

    private func triggerReattach() {
        guard !appLock.isLocked,
              AppLockPolicy.allowsNativeTerminalNetworkActivity(isLocked: appLock.isLocked) else {
            return
        }
        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
        Task {
            if let created = await terminalStore.reattachAdoptedSession() {
                onSessionReattached?(created)
            }
        }
    }

    private func releaseWakeLease() {
        if isWakeLeaseActive {
            isWakeLeaseActive = false
            keepAwake.setNativeLease(false, for: wakeLeaseOwnerID)
        }
    }

    private func triggerMacro(_ macro: TerminalMacro) {
        guard AppLockPolicy.allowsTerminalMacroDispatch(isLocked: appLock.isLocked),
              AppLockPolicy.allowsNativeTerminalInput(isLocked: appLock.isLocked) else {
            return
        }
        _ = terminalStore.sendInput(macro.effectiveSequence)
    }

    private func sendKeyBarSequence(_ rawSeq: String) {
        guard AppLockPolicy.allowsNativeTerminalInput(isLocked: appLock.isLocked) else { return }
        var effective = rawSeq
        // Map VT100 arrow sequences to DECCKM application cursor mode when active (vim/tmux/less).
        if terminalStore.engine.applicationCursorMode {
            switch rawSeq {
            case "\u{1B}[A": effective = "\u{1B}OA"
            case "\u{1B}[B": effective = "\u{1B}OB"
            case "\u{1B}[C": effective = "\u{1B}OC"
            case "\u{1B}[D": effective = "\u{1B}OD"
            default: break
            }
        }
        if isCtrlLatched, effective.count == 1, let ctrl = TerminalKeyEncoder.ctrlSequence(for: effective) {
            effective = ctrl
            isCtrlLatched = false
        } else if isAltLatched, !effective.isEmpty {
            effective = TerminalKeyEncoder.metaSequence(for: effective)
            isAltLatched = false
        }
        _ = terminalStore.sendInput(effective)
    }

    private func pasteClipboard() {
        guard AppLockPolicy.allowsNativeTerminalInput(isLocked: appLock.isLocked),
              let text = UIPasteboard.general.string,
              !text.isEmpty else { return }
        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
        _ = terminalStore.sendPaste(text)
    }

    private func enterSelectionMode() {
        guard !appLock.isLocked else { return }
        HapticsManager.shared.trigger(.medium, isLocked: appLock.isLocked)
        dismissKeyboardToken &+= 1
        terminalStore.enterSelectionMode()
    }

    private func summarizeTerminalLog() {
        guard AppLockPolicy.allowsOnDeviceSummary(isLocked: appLock.isLocked) else { return }
        let recent = terminalStore.engine.exportRecentPlainText(maxLines: 500, maxChars: 64 * 1024)
        onSummarizeTerminalLog?(recent)
    }
}

// MARK: - Native Terminal Key Bar (Shared by Docked Bar & Keyboard `inputAccessoryView`)

private struct NativeTerminalKeyBarView: View {
    let isCtrlLatched: Bool
    let isAltLatched: Bool
    @Binding var showMore: Bool
    let isKeyboardVisible: Bool
    let isDisabled: Bool
    let isLocked: Bool
    let onSendSequence: (String) -> Void
    let onToggleCtrl: () -> Void
    let onToggleAlt: () -> Void
    let onPaste: () -> Void
    let onToggleKeyboard: () -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 5) {
                keyButton("Esc", sequence: "\u{1B}", id: "esc")
                toggleKeyButton("Ctrl", isActive: isCtrlLatched, id: "ctrl", action: onToggleCtrl)
                keyButton("^C", sequence: "\u{03}", id: "ctrlC")
                keyButton("Tab", sequence: "\t", id: "tab")
                keyButton("↑", sequence: "\u{1B}[A", id: "up")
                keyButton("↓", sequence: "\u{1B}[B", id: "down")
                keyButton("←", sequence: "\u{1B}[D", id: "left")
                keyButton("→", sequence: "\u{1B}[C", id: "right")
                keyButton("⏎", sequence: "\r", id: "enter")
                toggleKeyButton("Alt", isActive: isAltLatched, id: "alt", action: onToggleAlt)

                Button {
                    HapticsManager.shared.trigger(.light, isLocked: isLocked)
                    showMore.toggle()
                } label: {
                    Text(showMore ? "«" : "»")
                        .font(.system(size: 13, weight: .bold, design: .monospaced))
                        .foregroundStyle(Color.white.opacity(0.86))
                        .frame(minWidth: 30, minHeight: 28)
                        .background(Color.white.opacity(0.10), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
                .buttonStyle(.plain)
                .disabled(isLocked)
                .accessibilityIdentifier("nativeTerminal.key.more")

                if showMore {
                    keyButton("⌫", sequence: "\u{7F}", id: "backspace")
                    keyButton("⇧Tab", sequence: "\u{1B}[Z", id: "shiftTab")
                    keyButton("^D", sequence: "\u{04}", id: "ctrlD")
                    keyButton("^Z", sequence: "\u{1A}", id: "ctrlZ")
                    keyButton("^L", sequence: "\u{0C}", id: "ctrlL")
                    keyButton("^R", sequence: "\u{12}", id: "ctrlR")

                    Button {
                        onPaste()
                    } label: {
                        Text("Paste")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(Color.white.opacity(0.92))
                            .padding(.horizontal, 9)
                            .frame(minHeight: 28)
                            .background(Color.white.opacity(0.12), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .disabled(isDisabled)
                    .accessibilityIdentifier("nativeTerminal.key.paste")
                }

                Button {
                    HapticsManager.shared.trigger(.light, isLocked: isLocked)
                    onToggleKeyboard()
                } label: {
                    Image(systemName: isKeyboardVisible ? "keyboard.chevron.compact.down" : "keyboard")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(Color.white.opacity(0.9))
                        .frame(minWidth: 34, minHeight: 28)
                        .background(Color.white.opacity(0.12), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
                .buttonStyle(.plain)
                .disabled(isLocked)
                .accessibilityLabel(isKeyboardVisible ? "Dismiss keyboard" : "Show keyboard")
                .accessibilityIdentifier("nativeTerminal.key.keyboardToggle")
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
        }
        .frame(height: 38)
        .background(NativeTerminalTheme.background)
        .overlay(alignment: .top) {
            Rectangle().fill(NativeTerminalTheme.border).frame(height: 0.5)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("nativeTerminal.keyBar")
    }

    private func keyButton(_ label: String, sequence: String, id: String) -> some View {
        Button {
            HapticsManager.shared.trigger(.light, isLocked: isLocked)
            onSendSequence(sequence)
        } label: {
            Text(label)
                .font(.system(size: 12, weight: .semibold, design: .monospaced))
                .foregroundStyle(Color.white.opacity(isDisabled ? 0.38 : 0.95))
                .padding(.horizontal, 8)
                .frame(minWidth: 30, minHeight: 28)
                .background(Color.white.opacity(0.12), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .stroke(Color.white.opacity(0.14), lineWidth: 0.5)
                )
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .accessibilityIdentifier("nativeTerminal.key.\(id)")
    }

    private func toggleKeyButton(
        _ label: String,
        isActive: Bool,
        id: String,
        action: @escaping () -> Void
    ) -> some View {
        Button {
            HapticsManager.shared.trigger(.selection, isLocked: isLocked)
            action()
        } label: {
            Text(label)
                .font(.system(size: 12, weight: .semibold, design: .monospaced))
                .foregroundStyle(isActive ? Color.white : Color.white.opacity(0.92))
                .padding(.horizontal, 9)
                .frame(minWidth: 34, minHeight: 28)
                .background(
                    isActive ? PocketTheme.accent : Color.white.opacity(0.12),
                    in: RoundedRectangle(cornerRadius: 6, style: .continuous)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .stroke(isActive ? PocketTheme.accent : Color.white.opacity(0.14), lineWidth: 0.5)
                )
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .accessibilityIdentifier("nativeTerminal.key.\(id)")
    }
}

// MARK: - Native Touch Selection Mode Overlay (Real `UITextView` Handles & Magnifying Loupe)

private struct NativeTerminalSelectionOverlayView: View {
    let snapshot: NativeTerminalSelectionSnapshot
    let fontSizePt: Int
    let isLocked: Bool
    let onCopyText: (String, String) -> Void
    let onDone: () -> Void

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                HStack(spacing: 5) {
                    Image(systemName: "snowflake")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(Color(red: 0x79 / 255.0, green: 0xC0 / 255.0, blue: 0xFF / 255.0))
                    Text("Selection Mode · Scrollback Frozen")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NativeTerminalTheme.foreground)
                        .lineLimit(1)
                }

                Spacer(minLength: 4)

                Button {
                    onCopyText(snapshot.plainText, "Copied terminal buffer")
                } label: {
                    Label("Copy All", systemImage: "doc.on.doc")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NativeTerminalTheme.foreground)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(Color.white.opacity(0.12), in: Capsule())
                }
                .buttonStyle(.plain)
                .disabled(snapshot.plainText.isEmpty || isLocked)
                .accessibilityIdentifier("nativeTerminal.selection.copyAllButton")

                Button("Done", action: onDone)
                    .font(.caption.weight(.bold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 11)
                    .padding(.vertical, 5)
                    .background(PocketTheme.accent, in: Capsule())
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("nativeTerminal.selection.doneButton")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(NativeTerminalTheme.surfaceElevated)
            .overlay(alignment: .bottom) {
                Rectangle().fill(NativeTerminalTheme.border).frame(height: 0.5)
            }

            if !snapshot.detectedTokens.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(snapshot.detectedTokens) { token in
                            Button {
                                let msg = token.kind == .url ? "Copied URL" : "Copied commit \(String(token.value.prefix(8)))"
                                onCopyText(token.value, msg)
                            } label: {
                                HStack(spacing: 4) {
                                    Image(systemName: token.kind == .url ? "link" : "number")
                                        .font(.system(size: 10, weight: .semibold))
                                    Text(token.kind == .url ? compactURL(token.value) : String(token.value.prefix(12)))
                                        .font(.system(size: 11, weight: .medium, design: .monospaced))
                                        .lineLimit(1)
                                }
                                .foregroundStyle(
                                    token.kind == .url
                                        ? Color(red: 0x79 / 255.0, green: 0xC0 / 255.0, blue: 0xFF / 255.0)
                                        : Color(red: 0x56 / 255.0, green: 0xD3 / 255.0, blue: 0x64 / 255.0)
                                )
                                .padding(.horizontal, 9)
                                .padding(.vertical, 5)
                                .background(Color.white.opacity(0.08), in: Capsule())
                                .overlay(Capsule().stroke(Color.white.opacity(0.14), lineWidth: 0.5))
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("nativeTerminal.selection.token.\(token.kind.rawValue)")
                        }
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                }
                .background(NativeTerminalTheme.background)
                .overlay(alignment: .bottom) {
                    Rectangle().fill(NativeTerminalTheme.border).frame(height: 0.5)
                }
            }

            SelectableTerminalTextView(
                lines: snapshot.lines,
                fontSizePt: fontSizePt
            )
            .accessibilityIdentifier("nativeTerminal.selection.textView")
        }
        .background(NativeTerminalTheme.background)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("nativeTerminal.selectionOverlay")
    }

    private func compactURL(_ raw: String) -> String {
        if raw.count <= 34 { return raw }
        return String(raw.prefix(33)) + "…"
    }
}

private struct SelectableTerminalTextView: UIViewRepresentable {
    let lines: [TerminalLine]
    let fontSizePt: Int

    func makeUIView(context: Context) -> UITextView {
        let tv = UITextView()
        tv.isEditable = false
        tv.isSelectable = true
        tv.backgroundColor = NativeTerminalTheme.backgroundUIColor
        tv.tintColor = NativeTerminalTheme.selectionTintUIColor
        tv.indicatorStyle = .white
        tv.dataDetectorTypes = [.link]
        tv.textContainerInset = UIEdgeInsets(top: 10, left: 8, bottom: 20, right: 8)
        tv.textContainer.lineFragmentPadding = 0
        tv.alwaysBounceVertical = true
        tv.attributedText = buildAttributedText()
        // Scroll to the bottom so the latest terminal output is immediately ready for selection.
        DispatchQueue.main.async {
            let endLoc = max(0, tv.attributedText.length - 1)
            tv.scrollRangeToVisible(NSRange(location: endLoc, length: 1))
        }
        return tv
    }

    func updateUIView(_ uiView: UITextView, context: Context) {
        // Frozen snapshot stays stable during active selection so handles/loupe never reset.
    }

    private func buildAttributedText() -> NSAttributedString {
        let regularFont = NativeTerminalFontProvider.regular(size: CGFloat(fontSizePt))
        let boldFont = NativeTerminalFontProvider.bold(size: CGFloat(fontSizePt))
        let italicFont = NativeTerminalFontProvider.italic(size: CGFloat(fontSizePt))
        let boldItalicFont = NativeTerminalFontProvider.boldItalic(size: CGFloat(fontSizePt))
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineHeightMultiple = NativeTerminalFontProvider.isUsingBundledFont ? 1.06 : 1.15
        paragraph.lineBreakMode = .byCharWrapping

        let result = NSMutableAttributedString()
        for (lineIdx, line) in lines.enumerated() {
            if lineIdx > 0 && !line.isWrapped {
                result.append(NSAttributedString(
                    string: "\n",
                    attributes: [
                        .font: regularFont,
                        .foregroundColor: NativeTerminalTheme.foregroundUIColor,
                        .paragraphStyle: paragraph,
                    ]
                ))
            }

            var lastNonBlank = line.cells.count - 1
            while lastNonBlank >= 0 {
                let c = line.cells[lastNonBlank]
                if c.width == 0 || !c.isBlankSpace || c.attributes.background != .defaultBackground || c.attributes.isInverse {
                    break
                }
                lastNonBlank -= 1
            }
            guard lastNonBlank >= 0 else { continue }

            var col = 0
            while col <= lastNonBlank {
                let firstCell = line.cells[col]
                if firstCell.width == 0 {
                    col += 1
                    continue
                }
                let attrs = firstCell.attributes
                var span = ""
                while col <= lastNonBlank {
                    let c = line.cells[col]
                    if c.width == 0 {
                        col += 1
                        continue
                    }
                    if c.attributes != attrs { break }
                    span.append(c.attributes.isHidden ? " " : c.displayString)
                    col += 1
                }
                let resolved = attrs.resolvedColors()
                let fgAlpha: CGFloat = attrs.isDim ? 0.62 : 1.0
                let font: UIFont
                switch (attrs.isBold, attrs.isItalic) {
                case (true, true): font = boldItalicFont
                case (true, false): font = boldFont
                case (false, true): font = italicFont
                case (false, false): font = regularFont
                }
                var nsAttrs: [NSAttributedString.Key: Any] = [
                    .font: font,
                    .foregroundColor: NativeTerminalTheme.uiColor(from: resolved.foreground, alpha: fgAlpha),
                    .paragraphStyle: paragraph,
                ]
                if resolved.hasNonDefaultBackground {
                    nsAttrs[.backgroundColor] = NativeTerminalTheme.uiColor(from: resolved.background)
                }
                if attrs.isUnderline {
                    nsAttrs[.underlineStyle] = NSUnderlineStyle.single.rawValue
                }
                if attrs.isStrikethrough {
                    nsAttrs[.strikethroughStyle] = NSUnderlineStyle.single.rawValue
                }
                result.append(NSAttributedString(string: span, attributes: nsAttrs))
            }
        }
        return result
    }
}

// MARK: - CoreText 120 Hz Representable + UIKit Container

private struct CoreTextTerminalRepresentable: UIViewRepresentable {
    let store: NativeTerminalStore
    let macroStore: TerminalMacroStore
    let colorBadge: HostColorBadgeInfo?
    @Binding var fontSizePt: Int
    @Binding var isTrackpadEnabled: Bool
    @Binding var trackpadMode: TerminalTrackpadScrollMode
    @Binding var isCtrlLatched: Bool
    @Binding var isAltLatched: Bool
    @Binding var isScrolledUp: Bool
    @Binding var isInputFocused: Bool
    let isLocked: Bool
    let focusRequestToken: Int
    let dismissKeyboardToken: Int
    let scrollToBottomToken: Int
    let onFontSizeChanged: (Int) -> Void
    let onEnterSelectionMode: () -> Void
    let onTriggerMacro: (TerminalMacro) -> Void
    let onOpenMacroEditor: () -> Void
    let onOpenFileBrowser: (() -> Void)?
    let onSummarizeTerminalLog: (() -> Void)?
    let onPasteFromClipboard: () -> Void
    let onShowToast: (NativeToastPayload) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    func makeUIView(context: Context) -> CoreTextTerminalContainerView {
        let view = CoreTextTerminalContainerView(
            store: store,
            fontSizePt: fontSizePt,
            accessoryState: context.coordinator.accessoryState
        )
        context.coordinator.bind(to: view)
        return view
    }

    func updateUIView(_ uiView: CoreTextTerminalContainerView, context: Context) {
        context.coordinator.parent = self
        context.coordinator.syncState(to: uiView)
    }

    @MainActor
    final class Coordinator: NSObject {
        var parent: CoreTextTerminalRepresentable
        let accessoryState = KeyboardAccessoryBridgeState()
        private var lastFocusToken: Int = 0
        private var lastDismissToken: Int = 0
        private var lastScrollBottomToken: Int = 0

        init(parent: CoreTextTerminalRepresentable) {
            self.parent = parent
            super.init()
            syncAccessoryState()
        }

        func bind(to view: CoreTextTerminalContainerView) {
            view.onFontSizeStepped = { [weak self] newSize in
                guard let self else { return }
                self.parent.fontSizePt = newSize
                self.parent.onFontSizeChanged(newSize)
            }
            view.onScrolledUpChanged = { [weak self] scrolledUp in
                DispatchQueue.main.async {
                    guard let self else { return }
                    if self.parent.isScrolledUp != scrolledUp {
                        self.parent.isScrolledUp = scrolledUp
                    }
                }
            }
            view.onLongPressSelect = { [weak self] in
                self?.parent.onEnterSelectionMode()
            }
            view.onCtrlLatchedChanged = { [weak self] latched in
                DispatchQueue.main.async {
                    guard let self else { return }
                    if self.parent.isCtrlLatched != latched {
                        self.parent.isCtrlLatched = latched
                    }
                }
            }
            view.onAltLatchedChanged = { [weak self] latched in
                DispatchQueue.main.async {
                    guard let self else { return }
                    if self.parent.isAltLatched != latched {
                        self.parent.isAltLatched = latched
                    }
                }
            }
            view.onPasteRequested = { [weak self] in
                self?.parent.onPasteFromClipboard()
            }
            view.onInputFocusedChanged = { [weak self] focused in
                DispatchQueue.main.async {
                    guard let self else { return }
                    if self.parent.isInputFocused != focused {
                        self.parent.isInputFocused = focused
                    }
                }
            }

            accessoryState.onToggleTrackpad = { [weak self] in
                self?.parent.isTrackpadEnabled.toggle()
            }
            accessoryState.onToggleTrackpadMode = { [weak self] in
                guard let self else { return }
                self.parent.trackpadMode = (self.parent.trackpadMode == .arrows) ? .tmuxScroll : .arrows
            }
            accessoryState.onTriggerMacro = { [weak self] macro in
                self?.parent.onTriggerMacro(macro)
            }
            accessoryState.onOpenMacroEditor = { [weak self] in
                self?.parent.onOpenMacroEditor()
            }
            accessoryState.onOpenFileBrowser = { [weak self] in
                self?.parent.onOpenFileBrowser?()
            }
            accessoryState.onSummarizeLog = { [weak self] in
                self?.parent.onSummarizeTerminalLog?()
            }
            accessoryState.onSendSequence = { [weak self, weak view] seq in
                view?.sendSoftKeySequence(seq)
                _ = self
            }
            accessoryState.onToggleCtrl = { [weak self] in
                self?.parent.isCtrlLatched.toggle()
            }
            accessoryState.onToggleAlt = { [weak self] in
                self?.parent.isAltLatched.toggle()
            }
            accessoryState.onPaste = { [weak self] in
                self?.parent.onPasteFromClipboard()
            }
            accessoryState.onDismissKeyboard = { [weak view] in
                view?.dismissKeyboard()
            }
            syncState(to: view)
        }

        func syncState(to view: CoreTextTerminalContainerView) {
            syncAccessoryState()
            view.applyConfiguration(
                fontSizePt: parent.fontSizePt,
                isTrackpadEnabled: parent.isTrackpadEnabled,
                trackpadMode: parent.trackpadMode,
                isCtrlLatched: parent.isCtrlLatched,
                isAltLatched: parent.isAltLatched,
                isLocked: parent.isLocked,
                bufferRevision: parent.store.bufferRevision
            )
            if parent.focusRequestToken != lastFocusToken {
                lastFocusToken = parent.focusRequestToken
                view.focusKeyboard()
            }
            if parent.dismissKeyboardToken != lastDismissToken {
                lastDismissToken = parent.dismissKeyboardToken
                view.dismissKeyboard()
            }
            if parent.scrollToBottomToken != lastScrollBottomToken {
                lastScrollBottomToken = parent.scrollToBottomToken
                view.scrollToBottom(animated: true)
            }
        }

        private func syncAccessoryState() {
            let nextMacroStore = parent.macroStore
            let nextBadge = parent.colorBadge
            let nextTrackpad = parent.isTrackpadEnabled
            let nextMode = parent.trackpadMode
            let nextCtrl = parent.isCtrlLatched
            let nextAlt = parent.isAltLatched
            let nextLocked = parent.isLocked
            let nextDisabled = parent.isLocked || !parent.store.canSendInput
            let nextHasFiles = parent.onOpenFileBrowser != nil
            let nextHasSummary = parent.onSummarizeTerminalLog != nil

            let changed = (accessoryState.macroStore !== nextMacroStore)
                || (accessoryState.colorBadge != nextBadge)
                || (accessoryState.isTrackpadEnabled != nextTrackpad)
                || (accessoryState.trackpadMode != nextMode)
                || (accessoryState.isCtrlLatched != nextCtrl)
                || (accessoryState.isAltLatched != nextAlt)
                || (accessoryState.isLocked != nextLocked)
                || (accessoryState.isDisabled != nextDisabled)
                || (accessoryState.hasFileBrowser != nextHasFiles)
                || (accessoryState.hasSummarizeLog != nextHasSummary)
            guard changed else { return }

            let stateRef = accessoryState
            DispatchQueue.main.async {
                if stateRef.macroStore !== nextMacroStore { stateRef.macroStore = nextMacroStore }
                if stateRef.colorBadge != nextBadge { stateRef.colorBadge = nextBadge }
                if stateRef.isTrackpadEnabled != nextTrackpad { stateRef.isTrackpadEnabled = nextTrackpad }
                if stateRef.trackpadMode != nextMode { stateRef.trackpadMode = nextMode }
                if stateRef.isCtrlLatched != nextCtrl { stateRef.isCtrlLatched = nextCtrl }
                if stateRef.isAltLatched != nextAlt { stateRef.isAltLatched = nextAlt }
                if stateRef.isLocked != nextLocked { stateRef.isLocked = nextLocked }
                if stateRef.isDisabled != nextDisabled { stateRef.isDisabled = nextDisabled }
                if stateRef.hasFileBrowser != nextHasFiles { stateRef.hasFileBrowser = nextHasFiles }
                if stateRef.hasSummarizeLog != nextHasSummary { stateRef.hasSummarizeLog = nextHasSummary }
            }
        }
    }
}

/// Shared observable bridge feeding SwiftUI `TerminalMacroBarView` + `NativeTerminalKeyBarView`
/// inside UIKit's `inputAccessoryView` cleanly with zero duplicate state.
@MainActor
private final class KeyboardAccessoryBridgeState: ObservableObject {
    @Published var macroStore: TerminalMacroStore = .shared
    @Published var colorBadge: HostColorBadgeInfo?
    @Published var isTrackpadEnabled: Bool = false
    @Published var trackpadMode: TerminalTrackpadScrollMode = .arrows
    @Published var isCtrlLatched: Bool = false
    @Published var isAltLatched: Bool = false
    @Published var isLocked: Bool = false
    @Published var isDisabled: Bool = false
    @Published var hasFileBrowser: Bool = false
    @Published var hasSummarizeLog: Bool = false

    var onToggleTrackpad: (() -> Void)?
    var onToggleTrackpadMode: (() -> Void)?
    var onTriggerMacro: ((TerminalMacro) -> Void)?
    var onOpenMacroEditor: (() -> Void)?
    var onOpenFileBrowser: (() -> Void)?
    var onSummarizeLog: (() -> Void)?
    var onSendSequence: ((String) -> Void)?
    var onToggleCtrl: (() -> Void)?
    var onToggleAlt: (() -> Void)?
    var onPaste: (() -> Void)?
    var onDismissKeyboard: (() -> Void)?
}

private struct NativeTerminalInputAccessoryContent: View {
    @ObservedObject var state: KeyboardAccessoryBridgeState
    @State private var showMore = false

    var body: some View {
        VStack(spacing: 0) {
            TerminalMacroBarView(
                macroStore: state.macroStore,
                colorBadge: state.colorBadge,
                isTrackpadEnabled: state.isTrackpadEnabled,
                trackpadMode: state.trackpadMode,
                isLocked: state.isLocked,
                onToggleTrackpad: { state.onToggleTrackpad?() },
                onToggleTrackpadMode: { state.onToggleTrackpadMode?() },
                onTriggerMacro: { macro in state.onTriggerMacro?(macro) },
                onOpenEditor: { state.onOpenMacroEditor?() },
                onOpenFileBrowser: state.hasFileBrowser ? { state.onOpenFileBrowser?() } : nil,
                onSummarizeTerminalLog: state.hasSummarizeLog ? { state.onSummarizeLog?() } : nil
            )

            NativeTerminalKeyBarView(
                isCtrlLatched: state.isCtrlLatched,
                isAltLatched: state.isAltLatched,
                showMore: $showMore,
                isKeyboardVisible: true,
                isDisabled: state.isDisabled,
                isLocked: state.isLocked,
                onSendSequence: { seq in state.onSendSequence?(seq) },
                onToggleCtrl: { state.onToggleCtrl?() },
                onToggleAlt: { state.onToggleAlt?() },
                onPaste: { state.onPaste?() },
                onToggleKeyboard: { state.onDismissKeyboard?() }
            )
        }
        .background(NativeTerminalTheme.background)
        .preferredColorScheme(.dark)
    }
}

/// UIKit container coordinating:
/// - `UIScrollView` (120 Hz native inertial scrolling over 5,000-line scrollback)
/// - `CoreTextTerminalCanvasView` (CoreText `CTLine` renderer pinned to visible viewport)
/// - `CADisplayLink` (60–120 Hz dirty-coalesced redraw + cursor blink)
/// - `TerminalKeyInputView` (`UIKeyInput` + hardware keyboard `pressesBegan` + `inputAccessoryView`)
/// - `UIPinchGestureRecognizer` (`TerminalPinchQuantizer`, 9..28 pt)
/// - `UIPanGestureRecognizer` (1-finger Touch Trackpad via `TerminalTrackpadQuantizer`)
/// - `UILongPressGestureRecognizer` (Native Touch Selection Mode)
@MainActor
private final class CoreTextTerminalContainerView: UIView, UIScrollViewDelegate, UIGestureRecognizerDelegate {
    private let store: NativeTerminalStore
    private let scrollView = UIScrollView()
    private let canvasView = CoreTextTerminalCanvasView()
    private let keyInputView: TerminalKeyInputView

    private var displayLink: CADisplayLink?
    private var fontSizePt: Int
    private var cellWidth: CGFloat = 8
    private var cellHeight: CGFloat = 16
    private var horizontalInset: CGFloat = 8
    private var verticalInset: CGFloat = 6

    private var isTrackpadEnabled: Bool = false
    private var trackpadMode: TerminalTrackpadScrollMode = .arrows
    private var isLocked: Bool = false
    private var isPinnedToBottom: Bool = true
    private var lastRenderedRevision: UInt64 = .max
    private var lastEvictedLines: Int = 0
    private var lastGridSize: TerminalGridSize?
    private var cursorBlinkOn: Bool = true
    private var lastCursorBlinkTimestamp: CFTimeInterval = 0
    private var needsRedraw: Bool = true
    private var keyboardOverlapBottom: CGFloat = 0
    private var lastReportedKeyboardScreenFrame: CGRect = .null

    private var pinchQuantizer = TerminalPinchQuantizer()
    private var trackpadQuantizer = TerminalTrackpadQuantizer()
    private var lastTrackpadTranslation: CGPoint = .zero

    private lazy var pinchGesture = UIPinchGestureRecognizer(target: self, action: #selector(handlePinch(_:)))
    private lazy var trackpadPanGesture = UIPanGestureRecognizer(target: self, action: #selector(handleTrackpadPan(_:)))
    private lazy var tapGesture = UITapGestureRecognizer(target: self, action: #selector(handleTap(_:)))
    private lazy var longPressGesture = UILongPressGestureRecognizer(target: self, action: #selector(handleLongPress(_:)))

    var onFontSizeStepped: ((Int) -> Void)?
    var onScrolledUpChanged: ((Bool) -> Void)?
    var onLongPressSelect: (() -> Void)?
    var onCtrlLatchedChanged: ((Bool) -> Void)?
    var onAltLatchedChanged: ((Bool) -> Void)?
    var onPasteRequested: (() -> Void)?
    var onInputFocusedChanged: ((Bool) -> Void)?

    init(
        store: NativeTerminalStore,
        fontSizePt: Int,
        accessoryState: KeyboardAccessoryBridgeState
    ) {
        self.store = store
        self.fontSizePt = TerminalPinchQuantizer.clampFontSize(fontSizePt)
        self.keyInputView = TerminalKeyInputView(accessoryState: accessoryState)
        super.init(frame: .zero)

        backgroundColor = NativeTerminalTheme.backgroundUIColor
        isOpaque = true

        // Hidden zero-frame key responder anchored in hierarchy so UIKit routes hardware
        // and software keyboard events cleanly without obstructing touch gestures.
        keyInputView.frame = CGRect(x: 0, y: 0, width: 1, height: 1)
        keyInputView.isHidden = false
        keyInputView.alpha = 0.01
        keyInputView.isUserInteractionEnabled = false
        keyInputView.onSendInput = { [weak self] data in
            guard let self, !self.isLocked else { return }
            _ = self.store.sendInput(data)
            self.resetCursorBlinkVisible()
        }
        keyInputView.onPasteRequested = { [weak self] in
            self?.onPasteRequested?()
        }
        keyInputView.onClearScrollback = { [weak self] in
            guard let self, !self.isLocked else { return }
            self.store.clearScrollbackAndVisibleScreen()
            self.updateScrollContentSize(keepBottomIfPinned: true)
            self.needsRedraw = true
        }
        keyInputView.onFontZoomDelta = { [weak self] delta in
            guard let self, !self.isLocked else { return }
            let next = TerminalPinchQuantizer.clampFontSize(self.fontSizePt + delta)
            guard next != self.fontSizePt else { return }
            self.fontSizePt = next
            self.rebuildFontMetrics()
            self.onFontSizeStepped?(next)
        }
        keyInputView.onCtrlLatchedChanged = { [weak self] latched in
            self?.onCtrlLatchedChanged?(latched)
        }
        keyInputView.onAltLatchedChanged = { [weak self] latched in
            self?.onAltLatchedChanged?(latched)
        }
        keyInputView.onFirstResponderChanged = { [weak self] focused in
            self?.resetCursorBlinkVisible()
            self?.onInputFocusedChanged?(focused)
        }
        keyInputView.applicationCursorModeProvider = { [weak store] in
            store?.engine.applicationCursorMode ?? false
        }
        addSubview(keyInputView)

        scrollView.backgroundColor = NativeTerminalTheme.backgroundUIColor
        scrollView.indicatorStyle = .white
        scrollView.alwaysBounceVertical = true
        scrollView.alwaysBounceHorizontal = false
        scrollView.showsHorizontalScrollIndicator = false
        scrollView.contentInsetAdjustmentBehavior = .never
        scrollView.delegate = self
        addSubview(scrollView)

        canvasView.backgroundColor = NativeTerminalTheme.backgroundUIColor
        canvasView.isOpaque = true
        canvasView.isUserInteractionEnabled = false
        scrollView.addSubview(canvasView)

        pinchGesture.delegate = self
        addGestureRecognizer(pinchGesture)

        trackpadPanGesture.minimumNumberOfTouches = 1
        trackpadPanGesture.maximumNumberOfTouches = 1
        trackpadPanGesture.isEnabled = false
        trackpadPanGesture.delegate = self
        addGestureRecognizer(trackpadPanGesture)

        tapGesture.cancelsTouchesInView = false
        tapGesture.delegate = self
        addGestureRecognizer(tapGesture)

        longPressGesture.minimumPressDuration = 0.45
        longPressGesture.delegate = self
        addGestureRecognizer(longPressGesture)

        rebuildFontMetrics()

        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleKeyboardFrameChange(_:)),
            name: UIResponder.keyboardWillChangeFrameNotification,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleKeyboardWillHide(_:)),
            name: UIResponder.keyboardWillHideNotification,
            object: nil
        )
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window != nil {
            startDisplayLink()
            updateKeyboardOverlap(animated: false)
            recomputeGridIfNeeded()
        } else {
            stopDisplayLink()
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        scrollView.frame = bounds
        syncCanvasFrameToViewport()
        updateKeyboardOverlap(animated: false)
        recomputeGridIfNeeded()
        updateScrollContentSize(keepBottomIfPinned: true)
        needsRedraw = true
    }

    @objc private func handleKeyboardFrameChange(_ notification: Notification) {
        guard let endFrame = notification.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect else {
            return
        }
        lastReportedKeyboardScreenFrame = endFrame
        updateKeyboardOverlap(animated: true)
    }

    @objc private func handleKeyboardWillHide(_ notification: Notification) {
        lastReportedKeyboardScreenFrame = .null
        updateKeyboardOverlap(animated: true)
    }

    /// Computes the exact vertical overlap (in points) between `scrollView` and the
    /// software keyboard + `inputAccessoryView` in window coordinates so the bottom
    /// terminal row (e.g. tmux status bar) never clips behind the macro/key bar.
    /// When SwiftUI has already shrunk the container above the keyboard, the intersection
    /// is `0`, avoiding any double-insetting.
    private func updateKeyboardOverlap(animated: Bool) {
        let nextOverlap: CGFloat
        if let window, !lastReportedKeyboardScreenFrame.isNull, !lastReportedKeyboardScreenFrame.isEmpty {
            let keyboardInWindow = window.convert(lastReportedKeyboardScreenFrame, from: window.screen.coordinateSpace)
            let scrollInWindow = scrollView.convert(scrollView.bounds, to: window)
            let intersection = scrollInWindow.intersection(keyboardInWindow)
            if !intersection.isNull && intersection.height > 0.5 && intersection.maxY >= scrollInWindow.maxY - 1 {
                nextOverlap = ceil(intersection.height)
            } else {
                nextOverlap = 0
            }
        } else {
            nextOverlap = 0
        }

        guard abs(nextOverlap - keyboardOverlapBottom) > 0.5 else { return }
        keyboardOverlapBottom = nextOverlap
        scrollView.contentInset.bottom = nextOverlap
        scrollView.verticalScrollIndicatorInsets.bottom = nextOverlap
        recomputeGridIfNeeded()
        updateScrollContentSize(keepBottomIfPinned: true)
        if animated && isPinnedToBottom {
            let maxOffsetY = computeMaxOffsetY(contentHeight: scrollView.contentSize.height)
            scrollView.setContentOffset(CGPoint(x: scrollView.contentOffset.x, y: maxOffsetY), animated: false)
        }
        syncCanvasFrameToViewport()
        needsRedraw = true
    }

    private func effectiveViewportHeight() -> CGFloat {
        max(0, scrollView.bounds.height - keyboardOverlapBottom)
    }

    private func computeMaxOffsetY(contentHeight: CGFloat) -> CGFloat {
        max(0, contentHeight + scrollView.contentInset.bottom - scrollView.bounds.height)
    }

    func applyConfiguration(
        fontSizePt: Int,
        isTrackpadEnabled: Bool,
        trackpadMode: TerminalTrackpadScrollMode,
        isCtrlLatched: Bool,
        isAltLatched: Bool,
        isLocked: Bool,
        bufferRevision: UInt64
    ) {
        let clampedFont = TerminalPinchQuantizer.clampFontSize(fontSizePt)
        if clampedFont != self.fontSizePt {
            self.fontSizePt = clampedFont
            rebuildFontMetrics()
        }
        if self.isTrackpadEnabled != isTrackpadEnabled {
            self.isTrackpadEnabled = isTrackpadEnabled
            trackpadPanGesture.isEnabled = isTrackpadEnabled && !isLocked
            scrollView.isScrollEnabled = !isTrackpadEnabled
            longPressGesture.isEnabled = !isTrackpadEnabled && !isLocked
            if !isTrackpadEnabled {
                trackpadQuantizer.end()
            }
        }
        if self.trackpadMode != trackpadMode {
            self.trackpadMode = trackpadMode
            trackpadQuantizer.setMode(trackpadMode)
        }
        self.isLocked = isLocked
        keyInputView.isLocked = isLocked
        keyInputView.isCtrlLatched = isCtrlLatched
        keyInputView.isAltLatched = isAltLatched

        if isLocked {
            if keyInputView.isFirstResponder {
                keyInputView.resignFirstResponder()
            }
            trackpadPanGesture.isEnabled = false
            longPressGesture.isEnabled = false
        }

        if bufferRevision != lastRenderedRevision {
            needsRedraw = true
        }
    }

    func focusKeyboard() {
        guard !isLocked else { return }
        _ = keyInputView.becomeFirstResponder()
        resetCursorBlinkVisible()
    }

    func dismissKeyboard() {
        if keyInputView.isFirstResponder {
            keyInputView.resignFirstResponder()
        }
    }

    func sendSoftKeySequence(_ seq: String) {
        guard !isLocked else { return }
        keyInputView.dispatchSoftKey(seq)
        resetCursorBlinkVisible()
    }

    func scrollToBottom(animated: Bool) {
        isPinnedToBottom = true
        onScrolledUpChanged?(false)
        let maxOffsetY = computeMaxOffsetY(contentHeight: scrollView.contentSize.height)
        let maxOffsetX = max(0, scrollView.contentSize.width - scrollView.bounds.width)
        let clampedX = min(max(0, scrollView.contentOffset.x), maxOffsetX)
        scrollView.setContentOffset(CGPoint(x: clampedX, y: maxOffsetY), animated: animated)
        syncCanvasFrameToViewport()
        needsRedraw = true
    }

    // MARK: - 120 Hz CADisplayLink Coalescing

    private func startDisplayLink() {
        guard displayLink == nil else { return }
        let link = CADisplayLink(target: self, selector: #selector(handleDisplayLink(_:)))
        link.preferredFrameRateRange = CAFrameRateRange(minimum: 60, maximum: 120, preferred: 120)
        link.add(to: .main, forMode: .common)
        displayLink = link
    }

    private func stopDisplayLink() {
        displayLink?.invalidate()
        displayLink = nil
    }

    @objc private func handleDisplayLink(_ link: CADisplayLink) {
        if isLocked { return }

        // Cursor blink every 550 ms while focused.
        if keyInputView.isFirstResponder {
            if lastCursorBlinkTimestamp == 0 {
                lastCursorBlinkTimestamp = link.timestamp
            } else if link.timestamp - lastCursorBlinkTimestamp >= 0.55 {
                lastCursorBlinkTimestamp = link.timestamp
                cursorBlinkOn.toggle()
                needsRedraw = true
            }
        } else if !cursorBlinkOn {
            cursorBlinkOn = true
            needsRedraw = true
        }

        let currentRev = store.engine.revision
        if currentRev != lastRenderedRevision {
            lastRenderedRevision = currentRev
            updateScrollContentSize(keepBottomIfPinned: true)
            needsRedraw = true
        }

        guard needsRedraw else { return }
        needsRedraw = false

        syncCanvasFrameToViewport()
        canvasView.renderState = CoreTextTerminalRenderState(
            engine: store.engine,
            scrollOffsetX: scrollView.contentOffset.x,
            scrollOffsetY: scrollView.contentOffset.y,
            cellWidth: cellWidth,
            cellHeight: cellHeight,
            horizontalInset: horizontalInset,
            verticalInset: verticalInset,
            fontSizePt: CGFloat(fontSizePt),
            isFocused: keyInputView.isFirstResponder,
            cursorBlinkOn: cursorBlinkOn
        )
        canvasView.setNeedsDisplay()
    }

    private func resetCursorBlinkVisible() {
        cursorBlinkOn = true
        lastCursorBlinkTimestamp = 0
        needsRedraw = true
    }

    // MARK: - Font Metrics & Grid Sizing

    private func rebuildFontMetrics() {
        let font = NativeTerminalFontProvider.regular(size: CGFloat(fontSizePt))
        let ctFont = font as CTFont
        var glyph: CGGlyph = 0
        var char: UniChar = 0x4D // 'M'
        CTFontGetGlyphsForCharacters(ctFont, &char, &glyph, 1)
        var advance = CGSize.zero
        CTFontGetAdvancesForGlyphs(ctFont, .horizontal, &glyph, &advance, 1)

        let measuredWidth = max(4.0, advance.width)
        let ascent = CTFontGetAscent(ctFont)
        let descent = CTFontGetDescent(ctFont)
        let leading = CTFontGetLeading(ctFont)
        let lineScale: CGFloat = NativeTerminalFontProvider.isUsingBundledFont ? 1.06 : 1.18
        let measuredHeight = max(8.0, ceil((ascent + descent + leading) * lineScale))

        cellWidth = measuredWidth
        cellHeight = measuredHeight
        canvasView.updateFonts(fontSizePt: CGFloat(fontSizePt))
        recomputeGridIfNeeded()
        updateScrollContentSize(keepBottomIfPinned: true)
        needsRedraw = true
    }

    private func recomputeGridIfNeeded() {
        let visibleHeight = max(bounds.height - keyboardOverlapBottom, 0)
        guard bounds.width > 16, visibleHeight > 16 else { return }
        guard let computed = TerminalGridCalculator.calculate(
            viewportWidth: Double(bounds.width),
            viewportHeight: Double(visibleHeight),
            cellWidth: Double(cellWidth),
            cellHeight: Double(cellHeight),
            horizontalInset: Double(horizontalInset),
            verticalInset: Double(verticalInset)
        ) else { return }

        if lastGridSize != computed {
            lastGridSize = computed
            let storeRef = store
            DispatchQueue.main.async {
                storeRef.updateViewportGridSize(computed)
            }
        }
    }

    private func updateScrollContentSize(keepBottomIfPinned: Bool) {
        let totalLines = max(store.engine.rows, store.engine.totalLineCount)
        let visibleHeight = effectiveViewportHeight()
        let contentHeight = max(
            visibleHeight,
            CGFloat(totalLines) * cellHeight + verticalInset * 2.0
        )
        let lineContentWidth = CGFloat(max(store.engine.cols, 1)) * cellWidth + horizontalInset * 2.0
        let needsHorizontalScroll = lineContentWidth > scrollView.bounds.width + 1.0
        let contentWidth = needsHorizontalScroll ? ceil(lineContentWidth) : scrollView.bounds.width
        if scrollView.showsHorizontalScrollIndicator != needsHorizontalScroll {
            scrollView.showsHorizontalScrollIndicator = needsHorizontalScroll
        }

        let currentEvicted = store.engine.scrollback.totalEvictedLines
        let evictedDelta = max(0, currentEvicted - lastEvictedLines)
        lastEvictedLines = currentEvicted

        let oldHeight = scrollView.contentSize.height
        let oldWidth = scrollView.contentSize.width
        if abs(oldHeight - contentHeight) > 0.5 || abs(oldWidth - contentWidth) > 0.5 {
            scrollView.contentSize = CGSize(width: contentWidth, height: contentHeight)
        }

        let maxOffsetX = max(0, contentWidth - scrollView.bounds.width)
        let clampedX = min(max(0, scrollView.contentOffset.x), maxOffsetX)
        let maxOffsetY = computeMaxOffsetY(contentHeight: contentHeight)
        if keepBottomIfPinned && isPinnedToBottom {
            if abs(scrollView.contentOffset.y - maxOffsetY) > 0.5 || abs(scrollView.contentOffset.x - clampedX) > 0.5 {
                scrollView.contentOffset = CGPoint(x: clampedX, y: maxOffsetY)
            }
        } else if !isPinnedToBottom && evictedDelta > 0 {
            // Keep the user's scroll position visually anchored when older lines evict at 5,000 cap.
            let adjustedY = max(0, scrollView.contentOffset.y - CGFloat(evictedDelta) * cellHeight)
            scrollView.contentOffset = CGPoint(x: clampedX, y: adjustedY)
        } else if abs(scrollView.contentOffset.x - clampedX) > 0.5 {
            scrollView.contentOffset = CGPoint(x: clampedX, y: scrollView.contentOffset.y)
        }
    }

    private func syncCanvasFrameToViewport() {
        let targetFrame = CGRect(origin: scrollView.contentOffset, size: scrollView.bounds.size)
        if canvasView.frame != targetFrame {
            canvasView.frame = targetFrame
        }
    }

    // MARK: - UIScrollViewDelegate

    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        syncCanvasFrameToViewport()
        let maxOffsetY = computeMaxOffsetY(contentHeight: scrollView.contentSize.height)
        let distanceFromBottom = maxOffsetY - scrollView.contentOffset.y
        let pinned = distanceFromBottom <= max(cellHeight * 1.5, 24)
        if pinned != isPinnedToBottom {
            isPinnedToBottom = pinned
            onScrolledUpChanged?(!pinned && store.engine.activeScrollbackCount > 0)
        } else if !pinned && store.engine.activeScrollbackCount == 0 {
            onScrolledUpChanged?(false)
        }
        needsRedraw = true
    }

    // MARK: - Touch Gestures (Pinch-to-Zoom, 1-Finger Trackpad, Tap Focus, Long-Press Select)

    @objc private func handlePinch(_ recognizer: UIPinchGestureRecognizer) {
        guard !isLocked else {
            pinchQuantizer.end()
            return
        }
        switch recognizer.state {
        case .began:
            pinchQuantizer.begin(initialFontSizePt: fontSizePt)
        case .changed:
            let steps = pinchQuantizer.update(scale: Double(recognizer.scale))
            if !steps.isEmpty {
                let totalDelta = steps.reduce(0, +)
                let nextSize = TerminalPinchQuantizer.clampFontSize(fontSizePt + totalDelta)
                if nextSize != fontSizePt {
                    fontSizePt = nextSize
                    rebuildFontMetrics()
                    HapticsManager.shared.trigger(.selection, isLocked: isLocked)
                    onFontSizeStepped?(nextSize)
                }
            }
        case .ended, .cancelled, .failed:
            pinchQuantizer.end()
        default:
            break
        }
    }

    @objc private func handleTrackpadPan(_ recognizer: UIPanGestureRecognizer) {
        guard isTrackpadEnabled,
              !isLocked,
              AppLockPolicy.allowsTerminalTrackpad(isLocked: isLocked) else {
            trackpadQuantizer.end()
            return
        }
        let translation = recognizer.translation(in: self)
        switch recognizer.state {
        case .began:
            lastTrackpadTranslation = translation
            trackpadQuantizer.begin(mode: trackpadMode)
        case .changed:
            let dx = Double(translation.x - lastTrackpadTranslation.x)
            let dy = Double(translation.y - lastTrackpadTranslation.y)
            lastTrackpadTranslation = translation
            let steps = trackpadQuantizer.update(deltaX: dx, deltaY: dy)
            guard !steps.isEmpty else { return }
            let appCursor = store.engine.applicationCursorMode
            for step in steps {
                let seq: String
                if appCursor {
                    switch step {
                    case .up: seq = "\u{1B}OA"
                    case .down: seq = "\u{1B}OB"
                    case .right: seq = "\u{1B}OC"
                    case .left: seq = "\u{1B}OD"
                    case .scrollUp, .scrollDown: seq = step.sequence
                    }
                } else {
                    seq = step.sequence
                }
                _ = store.sendInput(seq)
            }
            HapticsManager.shared.trigger(.selection, isLocked: isLocked)
        case .ended, .cancelled, .failed:
            trackpadQuantizer.end()
            lastTrackpadTranslation = .zero
        default:
            break
        }
    }

    @objc private func handleTap(_ recognizer: UITapGestureRecognizer) {
        guard !isLocked, recognizer.state == .ended else { return }
        focusKeyboard()
    }

    @objc private func handleLongPress(_ recognizer: UILongPressGestureRecognizer) {
        guard !isLocked, !isTrackpadEnabled, recognizer.state == .began else { return }
        onLongPressSelect?()
    }

    func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
        if gestureRecognizer === pinchGesture || otherGestureRecognizer === pinchGesture {
            return true
        }
        return false
    }
}

// MARK: - CoreText Render Canvas

private struct CoreTextTerminalRenderState {
    let engine: TerminalBufferEngine
    let scrollOffsetX: CGFloat
    let scrollOffsetY: CGFloat
    let cellWidth: CGFloat
    let cellHeight: CGFloat
    let horizontalInset: CGFloat
    let verticalInset: CGFloat
    let fontSizePt: CGFloat
    let isFocused: Bool
    let cursorBlinkOn: Bool
}

@MainActor
private final class CoreTextTerminalCanvasView: UIView {
    var renderState: CoreTextTerminalRenderState?

    private var regularFont: UIFont = NativeTerminalFontProvider.regular(size: 13)
    private var boldFont: UIFont = NativeTerminalFontProvider.bold(size: 13)
    private var italicFont: UIFont = NativeTerminalFontProvider.italic(size: 13)
    private var boldItalicFont: UIFont = NativeTerminalFontProvider.boldItalic(size: 13)
    private var fontAscent: CGFloat = 11
    private var fontDescent: CGFloat = 3

    override init(frame: CGRect) {
        super.init(frame: frame)
        contentMode = .redraw
        updateFonts(fontSizePt: 13)
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    func updateFonts(fontSizePt: CGFloat) {
        let regular = NativeTerminalFontProvider.regular(size: fontSizePt)
        let bold = NativeTerminalFontProvider.bold(size: fontSizePt)
        self.regularFont = regular
        self.boldFont = bold
        self.italicFont = NativeTerminalFontProvider.italic(size: fontSizePt)
        self.boldItalicFont = NativeTerminalFontProvider.boldItalic(size: fontSizePt)
        let ctFont = regular as CTFont
        fontAscent = CTFontGetAscent(ctFont)
        fontDescent = CTFontGetDescent(ctFont)
    }

    override func draw(_ rect: CGRect) {
        guard let ctx = UIGraphicsGetCurrentContext() else { return }

        // Always paint crisp #0b0e13 background across dirty rect.
        ctx.setFillColor(NativeTerminalTheme.backgroundUIColor.cgColor)
        ctx.fill(rect)

        guard let state = renderState else { return }
        let engine = state.engine
        let totalLines = engine.totalLineCount
        guard totalLines > 0, state.cellHeight > 1, state.cellWidth > 1 else { return }

        let firstRow = max(0, Int(floor((state.scrollOffsetY - state.verticalInset) / state.cellHeight)) - 1)
        let visibleCount = Int(ceil(bounds.height / state.cellHeight)) + 3
        let lastRow = min(totalLines - 1, firstRow + visibleCount)
        guard firstRow <= lastRow else { return }

        let cursorAbsoluteRow = engine.activeScrollbackCount + engine.cursorRow

        // 1. Background runs pass (UIKit top-down coordinates)
        for absRow in firstRow...lastRow {
            guard let line = engine.line(atAbsoluteRow: absRow) else { continue }
            let rowY = state.verticalInset + CGFloat(absRow) * state.cellHeight - state.scrollOffsetY
            let cells = line.cells
            let count = cells.count

            var col = 0
            while col < count {
                let cell = cells[col]
                let resolved = cell.attributes.resolvedColors()
                guard resolved.hasNonDefaultBackground else {
                    col += 1
                    continue
                }
                let runBg = resolved.background
                let startCol = col
                col += 1
                while col < count {
                    let nextResolved = cells[col].attributes.resolvedColors()
                    if !nextResolved.hasNonDefaultBackground || nextResolved.background != runBg {
                        break
                    }
                    col += 1
                }
                let runX = state.horizontalInset + CGFloat(startCol) * state.cellWidth - state.scrollOffsetX
                let runW = CGFloat(col - startCol) * state.cellWidth
                ctx.setFillColor(NativeTerminalTheme.uiColor(from: runBg).cgColor)
                ctx.fill(CGRect(x: runX, y: rowY, width: ceil(runW + 0.5), height: ceil(state.cellHeight + 0.5)))
            }

            // Cursor block / outline
            if engine.cursorVisible && absRow == cursorAbsoluteRow {
                let cursorX = state.horizontalInset + CGFloat(engine.cursorCol) * state.cellWidth - state.scrollOffsetX
                let cursorRect = CGRect(
                    x: cursorX,
                    y: rowY,
                    width: max(2, state.cellWidth),
                    height: state.cellHeight
                )
                if state.isFocused {
                    if state.cursorBlinkOn {
                        ctx.setFillColor(NativeTerminalTheme.cursorUIColor.withAlphaComponent(0.85).cgColor)
                        ctx.fill(cursorRect)
                    }
                } else {
                    ctx.setStrokeColor(NativeTerminalTheme.cursorUIColor.withAlphaComponent(0.75).cgColor)
                    ctx.setLineWidth(1.25)
                    ctx.stroke(cursorRect.insetBy(dx: 0.75, dy: 0.75))
                }
            }
        }

        // 2. CoreText foreground glyph pass (flipped CG coordinate space for CTLineDraw)
        ctx.saveGState()
        ctx.textMatrix = .identity
        ctx.translateBy(x: 0, y: bounds.height)
        ctx.scaleBy(x: 1, y: -1)

        let verticalPad = max(0, (state.cellHeight - (fontAscent + fontDescent)) * 0.5)
        let baselineOffsetFromRowTop = verticalPad + fontAscent

        for absRow in firstRow...lastRow {
            guard let line = engine.line(atAbsoluteRow: absRow) else { continue }
            let rowY = state.verticalInset + CGFloat(absRow) * state.cellHeight - state.scrollOffsetY
            let baselineY = bounds.height - (rowY + baselineOffsetFromRowTop)
            let isCursorRow = engine.cursorVisible && state.isFocused && state.cursorBlinkOn && absRow == cursorAbsoluteRow
            let cells = line.cells
            let count = cells.count

            var col = 0
            while col < count {
                let cell = cells[col]
                if cell.width == 0 || cell.attributes.isHidden {
                    col += 1
                    continue
                }
                if cell.isBlankSpace && !cell.attributes.isUnderline && !cell.attributes.isStrikethrough {
                    col += 1
                    continue
                }

                let isCellUnderFilledCursor = isCursorRow && col == engine.cursorCol
                let isFastASCII = cell.width == 1 && cell.extended == nil && cell.scalar >= 0x20 && cell.scalar <= 0x7E

                if isFastASCII && !isCellUnderFilledCursor {
                    // Batch contiguous ASCII cells with identical foreground/style into one CTLine.
                    let runAttrs = cell.attributes
                    let startCol = col
                    var text = ""
                    text.reserveCapacity(16)
                    while col < count {
                        if isCursorRow && col == engine.cursorCol { break }
                        let c = cells[col]
                        if c.width != 1 || c.extended != nil || c.scalar < 0x20 || c.scalar > 0x7E {
                            break
                        }
                        if c.attributes != runAttrs { break }
                        if c.isBlankSpace && !runAttrs.isUnderline && !runAttrs.isStrikethrough {
                            // Allow short internal spaces inside a run so we keep fewer CTLine calls,
                            // stopping only when a long trailing space run appears.
                            if col + 2 < count && cells[col + 1].isBlankSpace && cells[col + 2].isBlankSpace {
                                break
                            }
                        }
                        if let uni = Unicode.Scalar(c.scalar) {
                            text.unicodeScalars.append(uni)
                        }
                        col += 1
                    }
                    let originX = state.horizontalInset + CGFloat(startCol) * state.cellWidth - state.scrollOffsetX
                    drawCTRun(
                        text: text,
                        attributes: runAttrs,
                        underFilledCursor: false,
                        originX: originX,
                        baselineY: baselineY,
                        in: ctx
                    )
                } else {
                    // Non-ASCII / wide / combining / cursor-inverted cell drawn at exact grid column.
                    let originX = state.horizontalInset + CGFloat(col) * state.cellWidth - state.scrollOffsetX
                    drawCTRun(
                        text: cell.displayString,
                        attributes: cell.attributes,
                        underFilledCursor: isCellUnderFilledCursor,
                        originX: originX,
                        baselineY: baselineY,
                        in: ctx
                    )
                    col += max(1, Int(cell.width))
                }
            }
        }

        ctx.restoreGState()
    }

    private func drawCTRun(
        text: String,
        attributes: TerminalCellAttributes,
        underFilledCursor: Bool,
        originX: CGFloat,
        baselineY: CGFloat,
        in ctx: CGContext
    ) {
        guard !text.isEmpty else { return }
        let font: UIFont
        switch (attributes.isBold, attributes.isItalic) {
        case (true, true): font = boldItalicFont
        case (true, false): font = boldFont
        case (false, true): font = italicFont
        case (false, false): font = regularFont
        }

        let fgColor: UIColor
        if underFilledCursor {
            fgColor = NativeTerminalTheme.backgroundUIColor
        } else {
            let resolved = attributes.resolvedColors()
            fgColor = NativeTerminalTheme.uiColor(from: resolved.foreground, alpha: attributes.isDim ? 0.62 : 1.0)
        }

        var nsAttrs: [NSAttributedString.Key: Any] = [
            .font: font,
            .foregroundColor: fgColor,
        ]
        if attributes.isUnderline {
            nsAttrs[.underlineStyle] = NSUnderlineStyle.single.rawValue
        }
        if attributes.isStrikethrough {
            nsAttrs[.strikethroughStyle] = NSUnderlineStyle.single.rawValue
        }
        let attrStr = NSAttributedString(string: text, attributes: nsAttrs)
        let ctLine = CTLineCreateWithAttributedString(attrStr)
        ctx.textPosition = CGPoint(x: originX, y: baselineY)
        CTLineDraw(ctLine, ctx)
    }
}

// MARK: - UIKeyInput + Hardware Keyboard Pass-Through + Native Keyboard Accessory Bar

@MainActor
private final class TerminalKeyInputView: UIView, UIKeyInput, UITextInputTraits {
    var isLocked: Bool = false
    var isCtrlLatched: Bool = false
    var isAltLatched: Bool = false

    var onSendInput: ((String) -> Void)?
    var onPasteRequested: (() -> Void)?
    var onClearScrollback: (() -> Void)?
    var onFontZoomDelta: ((Int) -> Void)?
    var onCtrlLatchedChanged: ((Bool) -> Void)?
    var onAltLatchedChanged: ((Bool) -> Void)?
    var onFirstResponderChanged: ((Bool) -> Void)?
    var applicationCursorModeProvider: (() -> Bool)?

    private let accessoryHost: UIHostingController<NativeTerminalInputAccessoryContent>
    private let accessoryContainerView: UIInputView

    init(accessoryState: KeyboardAccessoryBridgeState) {
        self.accessoryHost = UIHostingController(
            rootView: NativeTerminalInputAccessoryContent(state: accessoryState)
        )
        self.accessoryContainerView = UIInputView(
            frame: CGRect(x: 0, y: 0, width: 320, height: 76),
            inputViewStyle: .default
        )
        super.init(frame: .zero)

        accessoryContainerView.allowsSelfSizing = true
        accessoryContainerView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        accessoryContainerView.isOpaque = true
        accessoryContainerView.backgroundColor = NativeTerminalTheme.backgroundUIColor
        accessoryHost.sizingOptions = [.intrinsicContentSize]
        accessoryHost.view.isOpaque = true
        accessoryHost.view.backgroundColor = NativeTerminalTheme.backgroundUIColor
        accessoryHost.view.translatesAutoresizingMaskIntoConstraints = false
        accessoryContainerView.addSubview(accessoryHost.view)
        NSLayoutConstraint.activate([
            accessoryHost.view.leadingAnchor.constraint(equalTo: accessoryContainerView.leadingAnchor),
            accessoryHost.view.trailingAnchor.constraint(equalTo: accessoryContainerView.trailingAnchor),
            accessoryHost.view.topAnchor.constraint(equalTo: accessoryContainerView.topAnchor),
            accessoryHost.view.bottomAnchor.constraint(equalTo: accessoryContainerView.bottomAnchor),
            accessoryHost.view.heightAnchor.constraint(greaterThanOrEqualToConstant: 76),
        ])
        accessoryContainerView.invalidateIntrinsicContentSize()

        // Suppress iPad floating shortcut assistant strip so our accessory bar sits flush.
        inputAssistantItem.leadingBarButtonGroups = []
        inputAssistantItem.trailingBarButtonGroups = []
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    override var canBecomeFirstResponder: Bool {
        !isLocked
    }

    override var inputAccessoryView: UIView? {
        isLocked ? nil : accessoryContainerView
    }

    @discardableResult
    override func becomeFirstResponder() -> Bool {
        let result = super.becomeFirstResponder()
        if result {
            onFirstResponderChanged?(true)
        }
        return result
    }

    @discardableResult
    override func resignFirstResponder() -> Bool {
        let result = super.resignFirstResponder()
        if result {
            onFirstResponderChanged?(false)
        }
        return result
    }

    // MARK: UITextInputTraits (Raw Terminal Ergonomics)

    var autocorrectionType: UITextAutocorrectionType {
        get { .no }
        set {}
    }

    var autocapitalizationType: UITextAutocapitalizationType {
        get { .none }
        set {}
    }

    var spellCheckingType: UITextSpellCheckingType {
        get { .no }
        set {}
    }

    var smartQuotesType: UITextSmartQuotesType {
        get { .no }
        set {}
    }

    var smartDashesType: UITextSmartDashesType {
        get { .no }
        set {}
    }

    var smartInsertDeleteType: UITextSmartInsertDeleteType {
        get { .no }
        set {}
    }

    var keyboardAppearance: UIKeyboardAppearance {
        get { .dark }
        set {}
    }

    var keyboardType: UIKeyboardType {
        get { .asciiCapable }
        set {}
    }

    // MARK: UIKeyInput

    var hasText: Bool { true }

    func insertText(_ text: String) {
        guard !isLocked, !text.isEmpty else { return }
        if text == "\n" {
            onSendInput?("\r")
            return
        }
        if isCtrlLatched, text.count == 1, let ctrl = TerminalKeyEncoder.ctrlSequence(for: text) {
            isCtrlLatched = false
            onCtrlLatchedChanged?(false)
            onSendInput?(ctrl)
            return
        }
        if isAltLatched {
            isAltLatched = false
            onAltLatchedChanged?(false)
            onSendInput?(TerminalKeyEncoder.metaSequence(for: text))
            return
        }
        onSendInput?(text.replacingOccurrences(of: "\n", with: "\r"))
    }

    func deleteBackward() {
        guard !isLocked else { return }
        onSendInput?("\u{7F}")
    }

    func dispatchSoftKey(_ rawSeq: String) {
        guard !isLocked, !rawSeq.isEmpty else { return }
        let appCursor = applicationCursorModeProvider?() ?? false
        var effective = rawSeq
        if appCursor {
            switch rawSeq {
            case "\u{1B}[A": effective = "\u{1B}OA"
            case "\u{1B}[B": effective = "\u{1B}OB"
            case "\u{1B}[C": effective = "\u{1B}OC"
            case "\u{1B}[D": effective = "\u{1B}OD"
            default: break
            }
        }
        if isCtrlLatched, effective.count == 1, let ctrl = TerminalKeyEncoder.ctrlSequence(for: effective) {
            effective = ctrl
            isCtrlLatched = false
            onCtrlLatchedChanged?(false)
        } else if isAltLatched {
            effective = TerminalKeyEncoder.metaSequence(for: effective)
            isAltLatched = false
            onAltLatchedChanged?(false)
        }
        onSendInput?(effective)
    }

    // MARK: Hardware Keyboard Pass-Through (`Esc`, `Ctrl+C/D/Z/L/R`, arrows, `Tab`, `Meta`)

    override var keyCommands: [UIKeyCommand]? {
        guard !isLocked else { return [] }
        let specs: [(input: String, mods: UIKeyModifierFlags, action: Selector)] = [
            (UIKeyCommand.inputEscape, [], #selector(handleEscCommand)),
            ("\t", [], #selector(handleTabCommand)),
            ("\t", .shift, #selector(handleShiftTabCommand)),
            (UIKeyCommand.inputUpArrow, [], #selector(handleUpArrowCommand)),
            (UIKeyCommand.inputDownArrow, [], #selector(handleDownArrowCommand)),
            (UIKeyCommand.inputLeftArrow, [], #selector(handleLeftArrowCommand)),
            (UIKeyCommand.inputRightArrow, [], #selector(handleRightArrowCommand)),
            ("c", .control, #selector(handleCtrlCCommand)),
            ("d", .control, #selector(handleCtrlDCommand)),
            ("z", .control, #selector(handleCtrlZCommand)),
            ("l", .control, #selector(handleCtrlLCommand)),
            ("r", .control, #selector(handleCtrlRCommand)),
            ("v", .command, #selector(handleCmdVCommand)),
            ("k", .command, #selector(handleCmdKCommand)),
            ("=", .command, #selector(handleCmdPlusCommand)),
            ("-", .command, #selector(handleCmdMinusCommand)),
        ]
        return specs.map { spec in
            let cmd = UIKeyCommand(input: spec.input, modifierFlags: spec.mods, action: spec.action)
            cmd.wantsPriorityOverSystemBehavior = true
            return cmd
        }
    }

    @objc private func handleEscCommand() { sendSpecial(.escape) }
    @objc private func handleTabCommand() { sendSpecial(.tab) }
    @objc private func handleShiftTabCommand() { sendSpecial(.shiftTab) }
    @objc private func handleUpArrowCommand() { sendSpecial(.arrow(.up)) }
    @objc private func handleDownArrowCommand() { sendSpecial(.arrow(.down)) }
    @objc private func handleLeftArrowCommand() { sendSpecial(.arrow(.left)) }
    @objc private func handleRightArrowCommand() { sendSpecial(.arrow(.right)) }
    @objc private func handleCtrlCCommand() { onSendInput?("\u{03}") }
    @objc private func handleCtrlDCommand() { onSendInput?("\u{04}") }
    @objc private func handleCtrlZCommand() { onSendInput?("\u{1A}") }
    @objc private func handleCtrlLCommand() { onSendInput?("\u{0C}") }
    @objc private func handleCtrlRCommand() { onSendInput?("\u{12}") }
    @objc private func handleCmdVCommand() { onPasteRequested?() }
    @objc private func handleCmdKCommand() { onClearScrollback?() }
    @objc private func handleCmdPlusCommand() { onFontZoomDelta?(1) }
    @objc private func handleCmdMinusCommand() { onFontZoomDelta?(-1) }

    private func sendSpecial(_ key: TerminalSpecialKey) {
        guard !isLocked else { return }
        let appCursor = applicationCursorModeProvider?() ?? false
        onSendInput?(TerminalKeyEncoder.specialKeySequence(key, applicationCursorMode: appCursor))
    }

    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        guard !isLocked else {
            super.pressesBegan(presses, with: event)
            return
        }
        var handledAny = false
        let appCursor = applicationCursorModeProvider?() ?? false

        for press in presses {
            guard let key = press.key else { continue }
            let mods = key.modifierFlags

            // Let app-level Cmd shortcuts (Cmd+Shift+S, Cmd+N, Cmd+R, Cmd+[) bubble up cleanly.
            if mods.contains(.command) {
                continue
            }

            var termMods: TerminalKeyModifiers = []
            if mods.contains(.shift) { termMods.insert(.shift) }
            if mods.contains(.alternate) { termMods.insert(.alternate) }
            if mods.contains(.control) { termMods.insert(.control) }

            // Handle special key codes FIRST (before consulting `charactersIgnoringModifiers`,
            // which UIKit populates with symbolic strings like `"UIKeyInputLeftArrow"`).
            let specialKey: TerminalSpecialKey?
            switch key.keyCode {
            case .keyboardEscape:
                specialKey = .escape
            case .keyboardTab:
                specialKey = .tab
            case .keyboardUpArrow:
                specialKey = .arrow(.up)
            case .keyboardDownArrow:
                specialKey = .arrow(.down)
            case .keyboardLeftArrow:
                specialKey = .arrow(.left)
            case .keyboardRightArrow:
                specialKey = .arrow(.right)
            case .keyboardDeleteForward:
                specialKey = .delete
            case .keyboardHome:
                specialKey = .home
            case .keyboardEnd:
                specialKey = .end
            case .keyboardPageUp:
                specialKey = .pageUp
            case .keyboardPageDown:
                specialKey = .pageDown
            case .keyboardDeleteOrBackspace where termMods.contains(.alternate) || termMods.contains(.control):
                specialKey = .backspace
            case .keyboardReturnOrEnter where termMods.contains(.alternate),
                 .keypadEnter where termMods.contains(.alternate):
                specialKey = .enter
            default:
                specialKey = nil
            }

            if let specialKey {
                onSendInput?(TerminalKeyEncoder.specialKeySequence(
                    specialKey,
                    modifiers: termMods,
                    applicationCursorMode: appCursor
                ))
                handledAny = true
                continue
            }

            if termMods.contains(.control) || termMods.contains(.alternate),
               let seq = TerminalKeyEncoder.hardwareCharacterSequence(
                   charactersIgnoringModifiers: key.charactersIgnoringModifiers,
                   modifiers: termMods
               ) {
                onSendInput?(seq)
                handledAny = true
                continue
            }
        }

        if !handledAny {
            super.pressesBegan(presses, with: event)
        }
    }
}
#endif
