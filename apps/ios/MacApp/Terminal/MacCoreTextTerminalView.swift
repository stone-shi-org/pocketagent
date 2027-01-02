#if os(macOS)
import AppKit
import CoreGraphics
import CoreText
import Foundation
import PocketAgentCore
import QuartzCore
import SwiftUI

// MARK: - Bundled Nerd Font Provider (JetBrainsMono Nerd Font Mono)

private enum MacTerminalFontProvider {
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
        return NSFont(name: regularPostScriptName, size: 13) != nil
    }

    static func regular(size: CGFloat) -> NSFont {
        _ = registrationDone
        return NSFont(name: regularPostScriptName, size: size)
            ?? .monospacedSystemFont(ofSize: size, weight: .regular)
    }

    static func bold(size: CGFloat) -> NSFont {
        _ = registrationDone
        return NSFont(name: boldPostScriptName, size: size)
            ?? .monospacedSystemFont(ofSize: size, weight: .bold)
    }

    static func italic(size: CGFloat) -> NSFont {
        _ = registrationDone
        return NSFont(name: italicPostScriptName, size: size)
            ?? NSFontManager.shared.convert(regular(size: size), toHaveTrait: .italicFontMask)
    }

    static func boldItalic(size: CGFloat) -> NSFont {
        _ = registrationDone
        return NSFont(name: boldItalicPostScriptName, size: size)
            ?? NSFontManager.shared.convert(bold(size: size), toHaveTrait: .italicFontMask)
    }
}

// MARK: - Dark `#0b0e13` Terminal Theme (Matches `TerminalPalette` & iOS PA-394)

public enum MacTerminalTheme {
    public static let backgroundNSColor = nsColor(from: TerminalPalette.defaultBackground)
    public static let foregroundNSColor = nsColor(from: TerminalPalette.defaultForeground)
    public static let cursorNSColor = nsColor(from: TerminalPalette.cursor)
    public static let selectionNSColor = nsColor(from: TerminalPalette.selectionBackground)
    public static let imeBackgroundNSColor = NSColor(srgbRed: 0x1B / 255.0, green: 0x24 / 255.0, blue: 0x33 / 255.0, alpha: 0.98)
    public static let imeBorderNSColor = NSColor(srgbRed: 0x58 / 255.0, green: 0xA6 / 255.0, blue: 0xFF / 255.0, alpha: 0.92)
    public static let imeTextNSColor = NSColor(srgbRed: 0xF0 / 255.0, green: 0xF6 / 255.0, blue: 0xFC / 255.0, alpha: 1.0)
    public static let linkUnderlineNSColor = NSColor(srgbRed: 0x79 / 255.0, green: 0xC0 / 255.0, blue: 0xFF / 255.0, alpha: 0.95)
    public static let commitUnderlineNSColor = NSColor(srgbRed: 0x56 / 255.0, green: 0xD3 / 255.0, blue: 0x64 / 255.0, alpha: 0.95)

    public static let background = Color(
        red: TerminalPalette.defaultBackground.redUnit,
        green: TerminalPalette.defaultBackground.greenUnit,
        blue: TerminalPalette.defaultBackground.blueUnit
    )
    public static let surfaceElevated = Color(
        red: 0x14 / 255.0,
        green: 0x19 / 255.0,
        blue: 0x22 / 255.0
    )
    public static let foreground = Color(
        red: TerminalPalette.defaultForeground.redUnit,
        green: TerminalPalette.defaultForeground.greenUnit,
        blue: TerminalPalette.defaultForeground.blueUnit
    )
    public static let accent = Color(
        red: 0x58 / 255.0,
        green: 0xA6 / 255.0,
        blue: 0xFF / 255.0
    )
    public static let border = Color.white.opacity(0.12)
    public static let textDim = Color.white.opacity(0.64)

    public static func nsColor(from rgb: TerminalRGB, alpha: CGFloat = 1.0) -> NSColor {
        NSColor(
            srgbRed: CGFloat(rgb.redUnit),
            green: CGFloat(rgb.greenUnit),
            blue: CGFloat(rgb.blueUnit),
            alpha: alpha
        )
    }
}

// MARK: - SwiftUI Bridge (`NSViewRepresentable`)

struct MacCoreTextTerminalRepresentable: NSViewRepresentable {
    let store: NativeTerminalStore
    @Binding var fontSizePt: Int
    @Binding var isScrolledUp: Bool
    let optionAsMeta: Bool
    let isLocked: Bool
    let bufferRevision: UInt64
    let focusRequestToken: Int
    let scrollToBottomToken: Int
    let clearScrollbackToken: Int
    let autoFocusOnAttach: Bool
    var initialScrollState: MacTabScrollState? = nil
    var onScrollStateChanged: ((MacTabScrollState) -> Void)? = nil
    var onUserInput: (() -> Void)? = nil
    let onFontSizeChanged: (Int) -> Void
    let onToggleOptionAsMeta: () -> Void
    let onShowToast: (NativeToastPayload) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    func makeNSView(context: Context) -> MacCoreTextTerminalContainerView {
        let view = MacCoreTextTerminalContainerView(
            store: store,
            fontSizePt: fontSizePt,
            autoFocusOnAttach: autoFocusOnAttach,
            initialScrollState: initialScrollState
        )
        context.coordinator.bind(to: view)
        return view
    }

    func updateNSView(_ nsView: MacCoreTextTerminalContainerView, context: Context) {
        context.coordinator.parent = self
        context.coordinator.syncState(to: nsView)
    }

    static func dismantleNSView(_ nsView: MacCoreTextTerminalContainerView, coordinator: Coordinator) {
        nsView.teardown()
    }

    @MainActor
    final class Coordinator {
        var parent: MacCoreTextTerminalRepresentable
        private var lastFocusToken: Int = 0
        private var lastScrollBottomToken: Int = 0
        private var lastClearScrollbackToken: Int = 0

        init(parent: MacCoreTextTerminalRepresentable) {
            self.parent = parent
            self.lastFocusToken = parent.focusRequestToken
            self.lastScrollBottomToken = parent.scrollToBottomToken
            self.lastClearScrollbackToken = parent.clearScrollbackToken
        }

        func bind(to view: MacCoreTextTerminalContainerView) {
            view.onFontSizeStepped = { [weak self] nextSize in
                guard let self else { return }
                if self.parent.fontSizePt != nextSize {
                    self.parent.fontSizePt = nextSize
                }
                self.parent.onFontSizeChanged(nextSize)
            }
            view.onScrolledUpChanged = { [weak self] scrolledUp in
                DispatchQueue.main.async {
                    guard let self else { return }
                    if self.parent.isScrolledUp != scrolledUp {
                        self.parent.isScrolledUp = scrolledUp
                    }
                }
            }
            view.onToggleOptionAsMeta = { [weak self] in
                self?.parent.onToggleOptionAsMeta()
            }
            view.onShowToast = { [weak self] toast in
                self?.parent.onShowToast(toast)
            }
            view.onScrollStateChanged = { [weak self] next in
                self?.parent.onScrollStateChanged?(next)
            }
            view.onUserInput = { [weak self] in
                self?.parent.onUserInput?()
            }
            syncState(to: view)
        }

        func syncState(to view: MacCoreTextTerminalContainerView) {
            view.applyConfiguration(
                store: parent.store,
                fontSizePt: parent.fontSizePt,
                optionAsMeta: parent.optionAsMeta,
                isLocked: parent.isLocked,
                bufferRevision: parent.bufferRevision
            )
            if parent.focusRequestToken != lastFocusToken {
                lastFocusToken = parent.focusRequestToken
                view.focusTerminal()
            }
            if parent.scrollToBottomToken != lastScrollBottomToken {
                lastScrollBottomToken = parent.scrollToBottomToken
                view.scrollToBottom()
            }
            if parent.clearScrollbackToken != lastClearScrollbackToken {
                lastClearScrollbackToken = parent.clearScrollbackToken
                view.clearScrollback()
            }
        }
    }
}

// MARK: - Weak DisplayLink Proxy & Flipped Spacer

@MainActor
private final class WeakDisplayLinkProxy: NSObject {
    weak var target: MacCoreTextTerminalContainerView?

    init(target: MacCoreTextTerminalContainerView) {
        self.target = target
        super.init()
    }

    @objc func step(_ link: CADisplayLink) {
        target?.handleDisplayLink(link)
    }
}

private final class FlippedDocumentSpacerView: NSView {
    override var isFlipped: Bool { true }
    override var isOpaque: Bool { false }
}

// MARK: - Container Coordinating NSScrollView, CADisplayLink (60–120 Hz) & Resize

@MainActor
final class MacCoreTextTerminalContainerView: NSView {
    private var store: NativeTerminalStore
    private let scrollView = NSScrollView()
    private let spacerView = FlippedDocumentSpacerView()
    private let canvasView: MacTerminalCanvasView

    private let autoFocusOnAttach: Bool
    private var hasAutoFocused = false
    private var isTornDown = false

    private var fontSizePt: Int
    private var optionAsMeta: Bool = false
    private var isLocked: Bool = false
    private var cellWidth: CGFloat = 8
    private var cellHeight: CGFloat = 16
    private let horizontalInset: CGFloat = 10
    private let verticalInset: CGFloat = 8

    private var isPinnedToBottom: Bool = true
    private var pendingInitialScrollState: MacTabScrollState?
    private var isApplyingRestoredScroll: Bool = false
    private var lastRenderedRevision: UInt64 = .max
    private var lastEvictedLines: Int = 0
    private var lastGridSize: TerminalGridSize?
    private var cursorBlinkOn: Bool = true
    private var lastCursorBlinkTimestamp: CFTimeInterval = 0
    private var needsRedraw: Bool = true
    private var dragAutoScrollVelocity: CGFloat = 0

    nonisolated(unsafe) private var displayLink: CADisplayLink?
    nonisolated(unsafe) private var clipBoundsObserver: NSObjectProtocol?
    nonisolated(unsafe) private var windowScreenObserver: NSObjectProtocol?
    nonisolated(unsafe) private var windowKeyObserver: NSObjectProtocol?
    nonisolated(unsafe) private var windowResignObserver: NSObjectProtocol?

    var onFontSizeStepped: ((Int) -> Void)?
    var onScrolledUpChanged: ((Bool) -> Void)?
    var onToggleOptionAsMeta: (() -> Void)?
    var onShowToast: ((NativeToastPayload) -> Void)?
    var onScrollStateChanged: ((MacTabScrollState) -> Void)?
    var onUserInput: (() -> Void)?

    init(
        store: NativeTerminalStore,
        fontSizePt: Int,
        autoFocusOnAttach: Bool,
        initialScrollState: MacTabScrollState? = nil
    ) {
        self.store = store
        self.fontSizePt = MacTerminalFontZoom.clamp(fontSizePt)
        self.autoFocusOnAttach = autoFocusOnAttach
        self.pendingInitialScrollState = initialScrollState
        self.isPinnedToBottom = initialScrollState?.isPinnedToBottom ?? true
        self.canvasView = MacTerminalCanvasView(store: store)
        super.init(frame: .zero)

        wantsLayer = true
        layer?.backgroundColor = MacTerminalTheme.backgroundNSColor.cgColor

        scrollView.hasVerticalScroller = true
        scrollView.hasHorizontalScroller = false
        scrollView.autohidesScrollers = true
        scrollView.scrollerStyle = .overlay
        scrollView.scrollerKnobStyle = .light
        scrollView.drawsBackground = true
        scrollView.backgroundColor = MacTerminalTheme.backgroundNSColor
        scrollView.borderType = .noBorder
        scrollView.contentView.postsBoundsChangedNotifications = true
        scrollView.documentView = spacerView
        addSubview(scrollView)

        spacerView.addSubview(canvasView)

        canvasView.onSendInput = { [weak self] data in
            guard let self, !self.isLocked else { return }
            _ = self.store.sendInput(data)
            self.onUserInput?()
            self.resetCursorBlinkVisible()
            if !self.isPinnedToBottom {
                self.scrollToBottom()
            }
        }
        canvasView.onZoomChange = { [weak self] nextSize in
            guard let self, !self.isLocked else { return }
            let clamped = MacTerminalFontZoom.clamp(nextSize)
            guard clamped != self.fontSizePt else { return }
            self.fontSizePt = clamped
            self.rebuildFontMetrics()
            self.onFontSizeStepped?(clamped)
        }
        canvasView.onClearScrollback = { [weak self] in
            self?.clearScrollback()
        }
        canvasView.onToggleOptionAsMeta = { [weak self] in
            self?.onToggleOptionAsMeta?()
        }
        canvasView.onShowToast = { [weak self] toast in
            self?.onShowToast?(toast)
        }
        canvasView.onFocusChanged = { [weak self] in
            self?.resetCursorBlinkVisible()
        }
        canvasView.onNeedsRedraw = { [weak self] in
            self?.needsRedraw = true
            self?.pushRenderState(immediate: true)
        }
        canvasView.onDragAutoScrollVelocity = { [weak self] velocity in
            self?.dragAutoScrollVelocity = velocity
        }
        canvasView.currentFontSizeProvider = { [weak self] in
            self?.fontSizePt ?? MacTerminalFontZoom.defaultFontSizePt
        }

        clipBoundsObserver = NotificationCenter.default.addObserver(
            forName: NSView.boundsDidChangeNotification,
            object: scrollView.contentView,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.handleClipViewBoundsChanged()
            }
        }

        rebuildFontMetrics()
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    deinit {
        displayLink?.invalidate()
        if let token = clipBoundsObserver {
            NotificationCenter.default.removeObserver(token)
        }
        if let token = windowScreenObserver {
            NotificationCenter.default.removeObserver(token)
        }
        if let token = windowKeyObserver {
            NotificationCenter.default.removeObserver(token)
        }
        if let token = windowResignObserver {
            NotificationCenter.default.removeObserver(token)
        }
    }

    override var isFlipped: Bool { true }
    override var isOpaque: Bool { true }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        removeWindowObservers()
        guard !isTornDown, let window else {
            stopDisplayLink()
            return
        }
        let nc = NotificationCenter.default
        windowScreenObserver = nc.addObserver(
            forName: NSWindow.didChangeScreenNotification,
            object: window,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, !self.isTornDown, self.window != nil else { return }
                self.restartDisplayLink()
            }
        }
        windowKeyObserver = nc.addObserver(
            forName: NSWindow.didBecomeKeyNotification,
            object: window,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.resetCursorBlinkVisible()
            }
        }
        windowResignObserver = nc.addObserver(
            forName: NSWindow.didResignKeyNotification,
            object: window,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.canvasView.clearHoverState()
                self?.needsRedraw = true
                self?.pushRenderState(immediate: true)
            }
        }
        startDisplayLink()
        recomputeGridIfNeeded()
        updateScrollContentSize(keepBottomIfPinned: true)
        pushRenderState(immediate: true)
        if autoFocusOnAttach && !hasAutoFocused && !isLocked {
            hasAutoFocused = true
            DispatchQueue.main.async { [weak self] in
                self?.focusTerminal()
            }
        }
    }

    override func layout() {
        super.layout()
        scrollView.frame = bounds
        syncCanvasFrameToViewport()
        recomputeGridIfNeeded()
        updateScrollContentSize(keepBottomIfPinned: true)
        pushRenderState(immediate: true)
    }

    func applyConfiguration(
        store: NativeTerminalStore,
        fontSizePt: Int,
        optionAsMeta: Bool,
        isLocked: Bool,
        bufferRevision: UInt64
    ) {
        if self.store !== store {
            self.store = store
            canvasView.replaceStore(store)
            lastRenderedRevision = .max
            lastEvictedLines = store.engine.scrollback.totalEvictedLines
            lastGridSize = nil
            isPinnedToBottom = true
            recomputeGridIfNeeded()
            updateScrollContentSize(keepBottomIfPinned: true)
            needsRedraw = true
        }

        let clampedFont = MacTerminalFontZoom.clamp(fontSizePt)
        if clampedFont != self.fontSizePt {
            self.fontSizePt = clampedFont
            rebuildFontMetrics()
        }

        self.optionAsMeta = optionAsMeta
        canvasView.optionAsMeta = optionAsMeta

        if self.isLocked != isLocked {
            self.isLocked = isLocked
            canvasView.setLocked(isLocked)
            if isLocked {
                dragAutoScrollVelocity = 0
                if window?.firstResponder === canvasView {
                    window?.makeFirstResponder(nil)
                }
            }
            needsRedraw = true
        }

        if bufferRevision != lastRenderedRevision {
            needsRedraw = true
        }
    }

    func focusTerminal() {
        guard !isLocked, !isTornDown, let window else { return }
        if window.firstResponder !== canvasView {
            window.makeFirstResponder(canvasView)
        }
        resetCursorBlinkVisible()
    }

    func scrollToBottom() {
        isPinnedToBottom = true
        onScrolledUpChanged?(false)
        let maxOffsetY = max(0, spacerView.frame.height - scrollView.contentView.bounds.height)
        scrollView.contentView.scroll(to: NSPoint(x: 0, y: maxOffsetY))
        scrollView.reflectScrolledClipView(scrollView.contentView)
        syncCanvasFrameToViewport()
        needsRedraw = true
        pushRenderState(immediate: true)
    }

    func clearScrollback() {
        guard !isLocked else { return }
        store.clearScrollbackAndVisibleScreen()
        canvasView.clearSelection()
        canvasView.clearHoverState()
        lastEvictedLines = store.engine.scrollback.totalEvictedLines
        updateScrollContentSize(keepBottomIfPinned: true)
        needsRedraw = true
        pushRenderState(immediate: true)
    }

    func teardown() {
        guard !isTornDown else { return }
        isTornDown = true
        stopDisplayLink()
        removeWindowObservers()
        if let token = clipBoundsObserver {
            NotificationCenter.default.removeObserver(token)
            clipBoundsObserver = nil
        }
        canvasView.teardown()
        onFontSizeStepped = nil
        onScrolledUpChanged = nil
        onToggleOptionAsMeta = nil
        onShowToast = nil
        onScrollStateChanged = nil
        onUserInput = nil
    }

    // MARK: - 120 Hz CADisplayLink Coalescing (macOS 14+ NSView.displayLink)

    private func startDisplayLink() {
        guard displayLink == nil, window != nil else { return }
        let proxy = WeakDisplayLinkProxy(target: self)
        let link = self.displayLink(target: proxy, selector: #selector(WeakDisplayLinkProxy.step(_:)))
        link.preferredFrameRateRange = CAFrameRateRange(minimum: 60, maximum: 120, preferred: 120)
        link.add(to: .main, forMode: .common)
        displayLink = link
    }

    private func stopDisplayLink() {
        displayLink?.invalidate()
        displayLink = nil
    }

    private func restartDisplayLink() {
        stopDisplayLink()
        startDisplayLink()
    }

    private func removeWindowObservers() {
        let nc = NotificationCenter.default
        if let token = windowScreenObserver {
            nc.removeObserver(token)
            windowScreenObserver = nil
        }
        if let token = windowKeyObserver {
            nc.removeObserver(token)
            windowKeyObserver = nil
        }
        if let token = windowResignObserver {
            nc.removeObserver(token)
            windowResignObserver = nil
        }
    }

    func handleDisplayLink(_ link: CADisplayLink) {
        guard !isTornDown, !isLocked else { return }

        // Smooth drag-to-select auto-scrolling when pointer drags above/below viewport edges.
        if abs(dragAutoScrollVelocity) > 0.1 {
            let currentY = scrollView.documentVisibleRect.origin.y
            let maxOffsetY = max(0, spacerView.frame.height - scrollView.contentView.bounds.height)
            let nextY = max(0, min(maxOffsetY, currentY + dragAutoScrollVelocity))
            if abs(nextY - currentY) > 0.25 {
                scrollView.contentView.scroll(to: NSPoint(x: 0, y: nextY))
                scrollView.reflectScrolledClipView(scrollView.contentView)
                syncCanvasFrameToViewport()
                canvasView.extendDragSelectionForAutoScroll()
                needsRedraw = true
            }
        }

        // Cursor blink every 550 ms while focused and key, steady while composing or unfocused.
        let isFocused = canvasView.isActiveFirstResponder
        if isFocused && !canvasView.hasMarkedText() {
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
        pushRenderState(immediate: false)
    }

    private func pushRenderState(immediate: Bool) {
        syncCanvasFrameToViewport()
        let visibleOriginY = scrollView.documentVisibleRect.origin.y
        canvasView.renderState = MacTerminalRenderState(
            engine: store.engine,
            scrollOffsetY: visibleOriginY,
            cellWidth: cellWidth,
            cellHeight: cellHeight,
            horizontalInset: horizontalInset,
            verticalInset: verticalInset,
            fontSizePt: CGFloat(fontSizePt),
            isFocused: canvasView.isActiveFirstResponder,
            cursorBlinkOn: cursorBlinkOn
        )
        canvasView.needsDisplay = true
        if immediate {
            needsRedraw = false
        }
    }

    private func resetCursorBlinkVisible() {
        cursorBlinkOn = true
        lastCursorBlinkTimestamp = 0
        needsRedraw = true
        pushRenderState(immediate: true)
    }

    // MARK: - Font Metrics, Grid Sizing & Scroll Anchoring

    private func rebuildFontMetrics() {
        let font = MacTerminalFontProvider.regular(size: CGFloat(fontSizePt))
        let ctFont = font as CTFont
        var glyph: CGGlyph = 0
        var char: UniChar = 0x4D // 'M'
        CTFontGetGlyphsForCharacters(ctFont, &char, &glyph, 1)
        var advance = CGSize.zero
        CTFontGetAdvancesForGlyphs(ctFont, .horizontal, &glyph, &advance, 1)

        cellWidth = max(4.5, advance.width)
        let ascent = CTFontGetAscent(ctFont)
        let descent = CTFontGetDescent(ctFont)
        let leading = CTFontGetLeading(ctFont)
        let lineScale: CGFloat = MacTerminalFontProvider.isUsingBundledFont ? 1.06 : 1.2
        cellHeight = max(9.0, ceil((ascent + descent + leading) * lineScale))

        canvasView.updateFonts(fontSizePt: CGFloat(fontSizePt))
        recomputeGridIfNeeded()
        updateScrollContentSize(keepBottomIfPinned: true)
        needsRedraw = true
        pushRenderState(immediate: true)
    }

    private func recomputeGridIfNeeded() {
        let viewport = bounds.size
        guard viewport.width > 20, viewport.height > 20 else { return }
        guard let computed = TerminalGridCalculator.calculate(
            viewportWidth: Double(viewport.width),
            viewportHeight: Double(viewport.height),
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
        let clipSize = bounds.size
        guard clipSize.width > 0, clipSize.height > 0 else { return }
        let totalLines = max(store.engine.rows, store.engine.totalLineCount)
        let contentHeight = max(
            clipSize.height,
            CGFloat(totalLines) * cellHeight + verticalInset * 2.0
        )

        let currentEvicted = store.engine.scrollback.totalEvictedLines
        let evictedDelta = max(0, currentEvicted - lastEvictedLines)
        lastEvictedLines = currentEvicted
        if evictedDelta > 0 {
            canvasView.adjustSelectionForEvictedLines(evictedDelta)
        }

        if abs(spacerView.frame.height - contentHeight) > 0.5 || abs(spacerView.frame.width - clipSize.width) > 0.5 {
            spacerView.frame = CGRect(x: 0, y: 0, width: clipSize.width, height: contentHeight)
        }

        if store.engine.isAlternateScreenActive {
            isPinnedToBottom = true
            onScrolledUpChanged?(false)
        }

        let maxOffsetY = max(0, contentHeight - clipSize.height)
        if let saved = pendingInitialScrollState, maxOffsetY > 0, !store.engine.isAlternateScreenActive {
            pendingInitialScrollState = nil
            if !saved.isPinnedToBottom, let savedOffsetY = saved.scrollOffsetY {
                let clampedY = max(0, min(maxOffsetY, CGFloat(savedOffsetY)))
                isPinnedToBottom = false
                isApplyingRestoredScroll = true
                scrollView.contentView.scroll(to: NSPoint(x: 0, y: clampedY))
                scrollView.reflectScrolledClipView(scrollView.contentView)
                isApplyingRestoredScroll = false
                onScrolledUpChanged?(store.engine.activeScrollbackCount > 0)
                return
            }
        }
        let currentY = scrollView.documentVisibleRect.origin.y
        if keepBottomIfPinned && isPinnedToBottom {
            if abs(currentY - maxOffsetY) > 0.5 {
                scrollView.contentView.scroll(to: NSPoint(x: 0, y: maxOffsetY))
                scrollView.reflectScrolledClipView(scrollView.contentView)
            }
            if store.engine.activeScrollbackCount == 0 {
                onScrolledUpChanged?(false)
            }
        } else if !isPinnedToBottom && evictedDelta > 0 {
            let adjustedY = max(0, min(maxOffsetY, currentY - CGFloat(evictedDelta) * cellHeight))
            scrollView.contentView.scroll(to: NSPoint(x: 0, y: adjustedY))
            scrollView.reflectScrolledClipView(scrollView.contentView)
        } else if currentY > maxOffsetY + 0.5 {
            scrollView.contentView.scroll(to: NSPoint(x: 0, y: maxOffsetY))
            scrollView.reflectScrolledClipView(scrollView.contentView)
        }
    }

    private func syncCanvasFrameToViewport() {
        let visibleRect = scrollView.documentVisibleRect
        if canvasView.frame != visibleRect {
            canvasView.frame = visibleRect
        }
    }

    private func handleClipViewBoundsChanged() {
        guard !isTornDown else { return }
        syncCanvasFrameToViewport()
        let clipHeight = scrollView.contentView.bounds.height
        let maxOffsetY = max(0, spacerView.frame.height - clipHeight)
        let distanceFromBottom = maxOffsetY - scrollView.documentVisibleRect.origin.y
        let pinned = distanceFromBottom <= max(cellHeight * 1.5, 24)
        if pinned != isPinnedToBottom {
            isPinnedToBottom = pinned
            onScrolledUpChanged?(!pinned && store.engine.activeScrollbackCount > 0)
        } else if !pinned && store.engine.activeScrollbackCount == 0 {
            onScrolledUpChanged?(false)
        }
        if !isApplyingRestoredScroll && !store.engine.isAlternateScreenActive {
            onScrollStateChanged?(MacTabScrollState(
                scrollOffsetY: Double(max(0, scrollView.documentVisibleRect.origin.y)),
                isPinnedToBottom: pinned
            ))
        }
        canvasView.inputContext?.invalidateCharacterCoordinates()
        pushRenderState(immediate: true)
    }
}

// MARK: - Render Snapshot

private struct MacTerminalRenderState {
    let engine: TerminalBufferEngine
    let scrollOffsetY: CGFloat
    let cellWidth: CGFloat
    let cellHeight: CGFloat
    let horizontalInset: CGFloat
    let verticalInset: CGFloat
    let fontSizePt: CGFloat
    let isFocused: Bool
    let cursorBlinkOn: Bool
}

// MARK: - CoreText NSView Canvas + NSTextInputClient (CJK IME) + Selection + Tokens

@MainActor
private final class MacTerminalCanvasView: NSView, @preconcurrency NSTextInputClient, NSUserInterfaceValidations {
    private var store: NativeTerminalStore
    var renderState: MacTerminalRenderState?
    var optionAsMeta: Bool = false
    private(set) var isLocked: Bool = false

    private var regularFont: NSFont = MacTerminalFontProvider.regular(size: 13)
    private var boldFont: NSFont = MacTerminalFontProvider.bold(size: 13)
    private var italicFont: NSFont = MacTerminalFontProvider.italic(size: 13)
    private var boldItalicFont: NSFont = MacTerminalFontProvider.boldItalic(size: 13)
    private var fontAscent: CGFloat = 11
    private var fontDescent: CGFloat = 3

    private var imeBuffer = MacTerminalIMEBuffer()
    private var selection: MacTerminalSelection?
    private var dragAnchor: MacTerminalGridPoint?
    private var isDraggingSelection = false
    private var lastDragWindowPoint: NSPoint = .zero
    private var hoveredToken: MacTerminalTokenMatch?
    private var isCommandModifierDown: Bool = false
    private var altScreenWheelResidual: CGFloat = 0
    private var trackingArea: NSTrackingArea?

    var onSendInput: ((String) -> Void)?
    var onZoomChange: ((Int) -> Void)?
    var onClearScrollback: (() -> Void)?
    var onToggleOptionAsMeta: (() -> Void)?
    var onShowToast: ((NativeToastPayload) -> Void)?
    var onFocusChanged: (() -> Void)?
    var onNeedsRedraw: (() -> Void)?
    var onDragAutoScrollVelocity: ((CGFloat) -> Void)?
    var currentFontSizeProvider: (() -> Int)?

    init(store: NativeTerminalStore) {
        self.store = store
        super.init(frame: .zero)
        wantsLayer = true
        layer?.isOpaque = true
        layer?.backgroundColor = MacTerminalTheme.backgroundNSColor.cgColor
        updateFonts(fontSizePt: CGFloat(MacTerminalFontZoom.defaultFontSizePt))
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    var isActiveFirstResponder: Bool {
        guard let window else { return false }
        return window.isKeyWindow && window.firstResponder === self
    }

    override var isFlipped: Bool { true }
    override var isOpaque: Bool { true }
    override var wantsUpdateLayer: Bool { false }
    override var acceptsFirstResponder: Bool { !isLocked }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
        !isLocked
    }

    @discardableResult
    override func becomeFirstResponder() -> Bool {
        guard !isLocked else { return false }
        let ok = super.becomeFirstResponder()
        if ok {
            onFocusChanged?()
        }
        return ok
    }

    @discardableResult
    override func resignFirstResponder() -> Bool {
        if imeBuffer.hasMarkedText {
            inputContext?.discardMarkedText()
            imeBuffer.reset()
        }
        let ok = super.resignFirstResponder()
        if ok {
            onFocusChanged?()
        }
        return ok
    }

    func replaceStore(_ newStore: NativeTerminalStore) {
        store = newStore
        clearSelection()
        clearHoverState()
        resetIME()
        altScreenWheelResidual = 0
        renderState = nil
        needsDisplay = true
    }

    func setLocked(_ locked: Bool) {
        isLocked = locked
        if locked {
            clearSelection()
            clearHoverState()
            resetIME()
            isDraggingSelection = false
            dragAnchor = nil
            onDragAutoScrollVelocity?(0)
            toolTip = nil
            renderState = nil
            window?.invalidateCursorRects(for: self)
            needsDisplay = true
        }
    }

    func clearSelection() {
        if selection != nil {
            selection = nil
            needsDisplay = true
        }
    }

    func adjustSelectionForEvictedLines(_ evictedDelta: Int) {
        guard let current = selection else { return }
        selection = current.adjustedForEvictedLines(evictedDelta)
        needsDisplay = true
    }

    func clearHoverState() {
        if hoveredToken != nil || toolTip != nil {
            hoveredToken = nil
            toolTip = nil
            window?.invalidateCursorRects(for: self)
            needsDisplay = true
        }
    }

    func resetIME() {
        if imeBuffer.hasMarkedText {
            inputContext?.discardMarkedText()
        }
        imeBuffer.reset()
        needsDisplay = true
    }

    func teardown() {
        clearSelection()
        clearHoverState()
        resetIME()
        renderState = nil
        if let area = trackingArea {
            removeTrackingArea(area)
            trackingArea = nil
        }
        onSendInput = nil
        onZoomChange = nil
        onClearScrollback = nil
        onToggleOptionAsMeta = nil
        onShowToast = nil
        onFocusChanged = nil
        onNeedsRedraw = nil
        onDragAutoScrollVelocity = nil
        currentFontSizeProvider = nil
    }

    func updateFonts(fontSizePt: CGFloat) {
        let regular = MacTerminalFontProvider.regular(size: fontSizePt)
        let bold = MacTerminalFontProvider.bold(size: fontSizePt)
        self.regularFont = regular
        self.boldFont = bold
        self.italicFont = MacTerminalFontProvider.italic(size: fontSizePt)
        self.boldItalicFont = MacTerminalFontProvider.boldItalic(size: fontSizePt)

        let ctFont = regular as CTFont
        fontAscent = CTFontGetAscent(ctFont)
        fontDescent = CTFontGetDescent(ctFont)
    }

    // MARK: - Tracking Areas & Cursor

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let existing = trackingArea {
            removeTrackingArea(existing)
        }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.mouseMoved, .mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        trackingArea = area
    }

    override func resetCursorRects() {
        super.resetCursorRects()
        if isLocked {
            addCursorRect(bounds, cursor: .arrow)
        } else if hoveredToken != nil && isCommandModifierDown {
            addCursorRect(bounds, cursor: .pointingHand)
        } else {
            addCursorRect(bounds, cursor: .iBeam)
        }
    }

    // MARK: - Grid Coordinate Conversion

    private func gridPoint(forViewPoint point: NSPoint) -> MacTerminalGridPoint? {
        guard let state = renderState, state.cellWidth > 0.5, state.cellHeight > 0.5 else {
            return nil
        }
        let total = state.engine.totalLineCount
        let cols = max(1, state.engine.cols)
        guard total > 0 else { return nil }
        let absY = point.y + state.scrollOffsetY - state.verticalInset
        let row = max(0, min(total - 1, Int(floor(absY / state.cellHeight))))
        let col = max(0, min(cols - 1, Int(floor((point.x - state.horizontalInset) / state.cellWidth))))
        return MacTerminalGridPoint(absoluteRow: row, col: col)
    }

    private func tokenAt(viewPoint: NSPoint) -> MacTerminalTokenMatch? {
        guard !isLocked,
              let state = renderState,
              state.cellWidth > 0.5,
              state.cellHeight > 0.5 else {
            return nil
        }
        let absY = viewPoint.y + state.scrollOffsetY - state.verticalInset
        let rawRow = Int(floor(absY / state.cellHeight))
        let rawCol = Int(floor((viewPoint.x - state.horizontalInset) / state.cellWidth))
        guard rawRow >= 0, rawRow < state.engine.totalLineCount,
              rawCol >= 0, rawCol < state.engine.cols,
              let line = state.engine.line(atAbsoluteRow: rawRow) else {
            return nil
        }
        return MacTerminalTokenHitTester.token(at: rawCol, in: line, absoluteRow: rawRow)
    }

    // MARK: - Mouse Selection, Hover & Clickable URL / Commit-Hash Affordances

    override func flagsChanged(with event: NSEvent) {
        super.flagsChanged(with: event)
        let cmdDown = event.modifierFlags.intersection(.deviceIndependentFlagsMask).contains(.command)
        if cmdDown != isCommandModifierDown {
            isCommandModifierDown = cmdDown
            if hoveredToken != nil {
                window?.invalidateCursorRects(for: self)
                needsDisplay = true
            }
        }
    }

    override func mouseMoved(with event: NSEvent) {
        guard !isLocked, !isDraggingSelection else {
            clearHoverState()
            return
        }
        isCommandModifierDown = event.modifierFlags.intersection(.deviceIndependentFlagsMask).contains(.command)
        let local = convert(event.locationInWindow, from: nil)
        let match = tokenAt(viewPoint: local)
        if match != hoveredToken {
            hoveredToken = match
            if let match {
                switch match.token.kind {
                case .url:
                    toolTip = "⌘-click to copy URL · ⇧⌘-click to open"
                case .commitHash:
                    toolTip = "⌘-click to copy commit \(String(match.token.value.prefix(8)))"
                }
            } else {
                toolTip = nil
            }
            window?.invalidateCursorRects(for: self)
            needsDisplay = true
        }
    }

    override func mouseExited(with event: NSEvent) {
        clearHoverState()
    }

    override func mouseDown(with event: NSEvent) {
        guard !isLocked else { return }
        if window?.firstResponder !== self {
            window?.makeFirstResponder(self)
        }
        let mods = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        let local = convert(event.locationInWindow, from: nil)

        // ⌘-click copies URL or commit hash; ⇧⌘-click opens URL in default browser.
        if mods.contains(.command), event.clickCount == 1, let match = tokenAt(viewPoint: local) {
            handleTokenClick(match, openInBrowserIfURL: mods.contains(.shift))
            return
        }

        guard let point = gridPoint(forViewPoint: local), let state = renderState else {
            clearSelection()
            return
        }

        if event.clickCount == 3, let line = state.engine.line(atAbsoluteRow: point.absoluteRow) {
            selection = MacTerminalSelection.lineSelection(in: line, absoluteRow: point.absoluteRow)
            dragAnchor = selection?.anchor
            isDraggingSelection = false
            onNeedsRedraw?()
            return
        }

        if event.clickCount == 2, let line = state.engine.line(atAbsoluteRow: point.absoluteRow) {
            selection = MacTerminalSelection.wordSelection(in: line, absoluteRow: point.absoluteRow, col: point.col)
            dragAnchor = selection?.anchor
            isDraggingSelection = false
            onNeedsRedraw?()
            return
        }

        dragAnchor = point
        lastDragWindowPoint = event.locationInWindow
        isDraggingSelection = true
        if selection != nil {
            selection = nil
            onNeedsRedraw?()
        }
    }

    override func mouseDragged(with event: NSEvent) {
        guard !isLocked, isDraggingSelection, let anchor = dragAnchor else { return }
        lastDragWindowPoint = event.locationInWindow
        let local = convert(event.locationInWindow, from: nil)
        if let head = gridPoint(forViewPoint: local) {
            selection = MacTerminalSelection(anchor: anchor, head: head)
            onNeedsRedraw?()
        }
        let edgeMargin: CGFloat = 18
        if local.y < edgeMargin {
            let overflow = min(120, edgeMargin - local.y)
            onDragAutoScrollVelocity?(-max(4, overflow * 0.35))
        } else if local.y > bounds.height - edgeMargin {
            let overflow = min(120, local.y - (bounds.height - edgeMargin))
            onDragAutoScrollVelocity?(max(4, overflow * 0.35))
        } else {
            onDragAutoScrollVelocity?(0)
        }
    }

    override func mouseUp(with event: NSEvent) {
        isDraggingSelection = false
        onDragAutoScrollVelocity?(0)
    }

    func extendDragSelectionForAutoScroll() {
        guard !isLocked, isDraggingSelection, let anchor = dragAnchor else { return }
        let local = convert(lastDragWindowPoint, from: nil)
        if let head = gridPoint(forViewPoint: local) {
            selection = MacTerminalSelection(anchor: anchor, head: head)
        }
    }

    override func scrollWheel(with event: NSEvent) {
        guard !isLocked else { return }
        // In alternate screen (vim/less/tmux) with no scrollback, forward wheel ticks as arrows.
        if store.engine.isAlternateScreenActive && store.engine.activeScrollbackCount == 0 {
            let delta = event.hasPreciseScrollingDeltas ? event.scrollingDeltaY : (event.scrollingDeltaY * 18)
            altScreenWheelResidual += delta
            let stepThreshold: CGFloat = 18
            let appCursor = store.engine.applicationCursorMode
            while abs(altScreenWheelResidual) >= stepThreshold {
                let dir: TerminalArrowDirection = altScreenWheelResidual > 0 ? .up : .down
                altScreenWheelResidual += altScreenWheelResidual > 0 ? -stepThreshold : stepThreshold
                onSendInput?(TerminalKeyEncoder.arrowSequence(dir, applicationCursorMode: appCursor))
            }
            return
        }
        altScreenWheelResidual = 0
        super.scrollWheel(with: event)
    }

    private func handleTokenClick(_ match: MacTerminalTokenMatch, openInBrowserIfURL: Bool) {
        guard !isLocked else { return }
        switch match.token.kind {
        case .url:
            if openInBrowserIfURL,
               AppLockPolicy.allows(.externalNavigation, isLocked: isLocked),
               let url = URL(string: match.token.value),
               let scheme = url.scheme?.lowercased(),
               (scheme == "http" || scheme == "https"),
               url.host != nil {
                NSWorkspace.shared.open(url)
            } else {
                copyTextToPasteboard(match.token.value, toastMessage: "Copied URL")
            }
        case .commitHash:
            copyTextToPasteboard(match.token.value, toastMessage: "Copied commit \(String(match.token.value.prefix(8)))")
        }
    }

    // MARK: - Context Menu & Standard Edit Responder Actions

    override func menu(for event: NSEvent) -> NSMenu? {
        guard !isLocked else { return nil }
        let local = convert(event.locationInWindow, from: nil)
        let menu = NSMenu(title: "Terminal")

        if let match = tokenAt(viewPoint: local) {
            switch match.token.kind {
            case .url:
                let copyItem = NSMenuItem(title: "Copy URL", action: #selector(handleCopyURLMenuItem(_:)), keyEquivalent: "")
                copyItem.target = self
                copyItem.representedObject = match.token.value
                menu.addItem(copyItem)

                let openItem = NSMenuItem(title: "Open URL in Browser", action: #selector(handleOpenURLMenuItem(_:)), keyEquivalent: "")
                openItem.target = self
                openItem.representedObject = match.token.value
                menu.addItem(openItem)
            case .commitHash:
                let short = String(match.token.value.prefix(8))
                let copyItem = NSMenuItem(title: "Copy Commit \(short)", action: #selector(handleCopyCommitMenuItem(_:)), keyEquivalent: "")
                copyItem.target = self
                copyItem.representedObject = match.token.value
                menu.addItem(copyItem)
            }
            menu.addItem(.separator())
        }

        let copyItem = NSMenuItem(title: "Copy", action: #selector(copy(_:)), keyEquivalent: "c")
        copyItem.target = self
        copyItem.isEnabled = (selection != nil)
        menu.addItem(copyItem)

        let pasteItem = NSMenuItem(title: "Paste", action: #selector(paste(_:)), keyEquivalent: "v")
        pasteItem.target = self
        pasteItem.isEnabled = store.canSendInput && hasPasteboardString
        menu.addItem(pasteItem)

        let selectAllItem = NSMenuItem(title: "Select All", action: #selector(selectAll(_:)), keyEquivalent: "a")
        selectAllItem.target = self
        selectAllItem.isEnabled = store.engine.totalLineCount > 0
        menu.addItem(selectAllItem)

        menu.addItem(.separator())

        let optItem = NSMenuItem(title: "Use Option (⌥) as Meta", action: #selector(handleToggleOptionAsMetaMenuItem(_:)), keyEquivalent: "")
        optItem.target = self
        optItem.state = optionAsMeta ? .on : .off
        menu.addItem(optItem)

        let clearItem = NSMenuItem(title: "Clear Scrollback", action: #selector(handleClearScrollbackMenuItem(_:)), keyEquivalent: "K")
        clearItem.keyEquivalentModifierMask = [.command, .shift]
        clearItem.target = self
        menu.addItem(clearItem)

        return menu
    }

    private var hasPasteboardString: Bool {
        if let str = NSPasteboard.general.string(forType: .string) {
            return !str.isEmpty
        }
        return false
    }

    func validateUserInterfaceItem(_ item: any NSValidatedUserInterfaceItem) -> Bool {
        guard !isLocked else { return false }
        switch item.action {
        case #selector(copy(_:)):
            return selection != nil && AppLockPolicy.allowsNativeTerminalClipboardWrite(isLocked: isLocked)
        case #selector(paste(_:)):
            return store.canSendInput && hasPasteboardString && AppLockPolicy.allowsNativeTerminalInput(isLocked: isLocked)
        case #selector(selectAll(_:)):
            return store.engine.totalLineCount > 0
        default:
            return true
        }
    }

    @objc func copy(_ sender: Any?) {
        guard !isLocked,
              AppLockPolicy.allowsNativeTerminalClipboardWrite(isLocked: isLocked),
              let selection else {
            return
        }
        let text = selection.extractText(from: store.engine)
        guard !text.isEmpty else { return }
        copyTextToPasteboard(text, toastMessage: "Copied selection")
    }

    @objc func paste(_ sender: Any?) {
        guard !isLocked,
              AppLockPolicy.allowsNativeTerminalInput(isLocked: isLocked),
              let raw = NSPasteboard.general.string(forType: .string),
              !raw.isEmpty else {
            return
        }
        // Safe bracketed paste: strips embedded paste markers and ESC/control chars. Never logged.
        guard let formatted = MacTerminalPasteSanitizer.formatForPaste(
            raw,
            bracketedPasteEnabled: store.engine.bracketedPasteMode
        ) else {
            return
        }
        clearSelection()
        onSendInput?(formatted)
    }

    override func selectAll(_ sender: Any?) {
        guard !isLocked else { return }
        let total = store.engine.totalLineCount
        guard total > 0 else { return }
        let lastRow = total - 1
        let lastCol = max(0, (store.engine.line(atAbsoluteRow: lastRow)?.cells.count ?? store.engine.cols) - 1)
        selection = MacTerminalSelection(
            anchor: MacTerminalGridPoint(absoluteRow: 0, col: 0),
            head: MacTerminalGridPoint(absoluteRow: lastRow, col: lastCol)
        )
        onNeedsRedraw?()
    }

    @objc private func handleCopyURLMenuItem(_ sender: NSMenuItem) {
        guard let urlString = sender.representedObject as? String else { return }
        copyTextToPasteboard(urlString, toastMessage: "Copied URL")
    }

    @objc private func handleOpenURLMenuItem(_ sender: NSMenuItem) {
        guard !isLocked,
              AppLockPolicy.allows(.externalNavigation, isLocked: isLocked),
              let urlString = sender.representedObject as? String,
              let url = URL(string: urlString),
              let scheme = url.scheme?.lowercased(),
              (scheme == "http" || scheme == "https"),
              url.host != nil else {
            return
        }
        NSWorkspace.shared.open(url)
    }

    @objc private func handleCopyCommitMenuItem(_ sender: NSMenuItem) {
        guard let hash = sender.representedObject as? String else { return }
        copyTextToPasteboard(hash, toastMessage: "Copied commit \(String(hash.prefix(8)))")
    }

    @objc private func handleToggleOptionAsMetaMenuItem(_ sender: NSMenuItem) {
        guard !isLocked else { return }
        onToggleOptionAsMeta?()
    }

    @objc private func handleClearScrollbackMenuItem(_ sender: NSMenuItem) {
        guard !isLocked else { return }
        onClearScrollback?()
    }

    private func copyTextToPasteboard(_ text: String, toastMessage: String) {
        guard !isLocked,
              AppLockPolicy.allowsNativeTerminalClipboardWrite(isLocked: isLocked),
              !text.isEmpty else {
            return
        }
        // Write directly to NSPasteboard without ever logging `text`.
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        onShowToast?(NativeToastPayload(kind: .clipboard, message: toastMessage))
    }

    // MARK: - Keyboard Dispatch & Shortcuts

    private static func makeKeyEvent(from event: NSEvent) -> MacTerminalKeyEvent {
        let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        var mods: MacTerminalKeyModifiers = []
        if flags.contains(.shift) { mods.insert(.shift) }
        if flags.contains(.control) { mods.insert(.control) }
        if flags.contains(.option) { mods.insert(.option) }
        if flags.contains(.command) { mods.insert(.command) }
        if flags.contains(.numericPad) { mods.insert(.numericPad) }
        if flags.contains(.function) { mods.insert(.function) }
        return MacTerminalKeyEvent(
            keyCode: event.keyCode,
            characters: event.characters ?? "",
            charactersIgnoringModifiers: event.charactersIgnoringModifiers ?? "",
            modifiers: mods
        )
    }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        guard !isLocked, isActiveFirstResponder, event.type == .keyDown else {
            return false
        }
        let mapped = Self.makeKeyEvent(from: event)
        guard let action = MacTerminalKeyMapper.mapCommandShortcut(
            mapped,
            hasSelection: selection != nil,
            isLocked: isLocked
        ) else {
            return false
        }
        executeAction(action, rawEvent: event)
        return true
    }

    override func keyDown(with event: NSEvent) {
        guard !isLocked, AppLockPolicy.allowsNativeTerminalInput(isLocked: isLocked) else {
            return
        }
        let mapped = Self.makeKeyEvent(from: event)
        let action = MacTerminalKeyMapper.mapKeyDown(
            mapped,
            hasMarkedText: imeBuffer.hasMarkedText,
            hasSelection: selection != nil,
            optionAsMeta: optionAsMeta,
            applicationCursorMode: store.engine.applicationCursorMode,
            isLocked: isLocked
        )
        executeAction(action, rawEvent: event)
    }

    private func executeAction(_ action: MacTerminalKeyAction, rawEvent: NSEvent) {
        switch action {
        case .send(let sequence):
            clearSelection()
            onSendInput?(sequence)
        case .copy:
            copy(nil)
        case .paste:
            paste(nil)
        case .selectAll:
            selectAll(nil)
        case .clearScrollback:
            onClearScrollback?()
        case .zoomIn:
            let cur = currentFontSizeProvider?() ?? MacTerminalFontZoom.defaultFontSizePt
            onZoomChange?(MacTerminalFontZoom.zoomIn(from: cur))
        case .zoomOut:
            let cur = currentFontSizeProvider?() ?? MacTerminalFontZoom.defaultFontSizePt
            onZoomChange?(MacTerminalFontZoom.zoomOut(from: cur))
        case .zoomReset:
            onZoomChange?(MacTerminalFontZoom.reset())
        case .interpretTextInput:
            // Route through AppKit's input manager (handles CJK IME, dead keys, press-and-hold,
            // and normal typing). `insertText` / `setMarkedText` emit exactly once on commit;
            // we intentionally do NOT emit a raw `rawEvent.characters` fallback to prevent duplication.
            imeBuffer.beginKeyDown()
            interpretKeyEvents([rawEvent])
        case .passthrough:
            super.keyDown(with: rawEvent)
        }
    }

    override func doCommand(by selector: Selector) {
        // Mark handled without calling `super` (which beeps) and without emitting duplicate bytes.
        imeBuffer.markCommandHandled()
        if selector == #selector(NSResponder.cancelOperation(_:)), imeBuffer.cancelCompositionIfActive() {
            inputContext?.discardMarkedText()
            onNeedsRedraw?()
        }
    }

    // MARK: - NSTextInputClient (Proper CJK IME Composing & Candidate Window Anchor)

    func insertText(_ string: Any, replacementRange: NSRange) {
        guard !isLocked, AppLockPolicy.allowsNativeTerminalInput(isLocked: isLocked) else {
            resetIME()
            return
        }
        let raw = (string as? String) ?? (string as? NSAttributedString)?.string ?? ""
        if let committed = imeBuffer.commitText(raw) {
            clearSelection()
            onSendInput?(committed)
        }
        onNeedsRedraw?()
    }

    func setMarkedText(_ string: Any, selectedRange: NSRange, replacementRange: NSRange) {
        guard !isLocked else {
            resetIME()
            return
        }
        let raw = (string as? String) ?? (string as? NSAttributedString)?.string ?? ""
        imeBuffer.setMarkedText(raw, selectedRange: selectedRange)
        onNeedsRedraw?()
    }

    func unmarkText() {
        imeBuffer.unmarkText()
        onNeedsRedraw?()
    }

    func selectedRange() -> NSRange {
        imeBuffer.selectedRangeUTF16
    }

    func markedRange() -> NSRange {
        imeBuffer.markedRangeUTF16
    }

    func hasMarkedText() -> Bool {
        imeBuffer.hasMarkedText
    }

    func attributedSubstring(forProposedRange range: NSRange, actualRange: NSRangePointer?) -> NSAttributedString? {
        guard !isLocked, let slice = imeBuffer.substring(forProposedUTF16Range: range) else {
            return nil
        }
        actualRange?.pointee = slice.actualRange
        return NSAttributedString(string: slice.text, attributes: [.font: regularFont])
    }

    func validAttributesForMarkedText() -> [NSAttributedString.Key] {
        [.underlineStyle, .foregroundColor, .backgroundColor]
    }

    func firstRect(forCharacterRange range: NSRange, actualRange: NSRangePointer?) -> NSRect {
        if let state = renderState, let window {
            let engine = state.engine
            let cursorAbsRow = engine.activeScrollbackCount + engine.cursorRow
            let cursorX = state.horizontalInset + CGFloat(engine.cursorCol) * state.cellWidth
            let cursorY = state.verticalInset + CGFloat(cursorAbsRow) * state.cellHeight - state.scrollOffsetY
            let localRect = NSRect(x: cursorX, y: cursorY, width: max(2, state.cellWidth), height: state.cellHeight)
            let windowRect = convert(localRect, to: nil)
            actualRange?.pointee = NSRange(location: 0, length: 0)
            return window.convertToScreen(windowRect)
        }
        return .zero
    }

    func characterIndex(for point: NSPoint) -> Int {
        NSNotFound
    }

    // MARK: - CoreText Rendering (`#0b0e13`, ANSI-16/256/Truecolor, Selection, Cursor, IME)

    override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }

        ctx.setFillColor(MacTerminalTheme.backgroundNSColor.cgColor)
        ctx.fill(dirtyRect)

        guard !isLocked, let state = renderState else { return }
        let engine = state.engine
        let totalLines = engine.totalLineCount
        guard totalLines > 0, state.cellHeight > 1, state.cellWidth > 1 else { return }

        let firstRow = max(0, Int(floor((state.scrollOffsetY - state.verticalInset) / state.cellHeight)) - 1)
        let visibleCount = Int(ceil(bounds.height / state.cellHeight)) + 3
        let lastRow = min(totalLines - 1, firstRow + visibleCount)
        guard firstRow <= lastRow else { return }

        let cursorAbsRow = engine.activeScrollbackCount + engine.cursorRow
        let activeSelection = selection

        // 1. Background runs, selection highlight, cursor, and hover underlines (flipped top-down).
        for absRow in firstRow...lastRow {
            guard let line = engine.line(atAbsoluteRow: absRow) else { continue }
            let rowY = state.verticalInset + CGFloat(absRow) * state.cellHeight - state.scrollOffsetY
            let cells = line.cells
            let count = cells.count

            var col = 0
            while col < count {
                let resolved = cells[col].attributes.resolvedColors()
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
                let runX = state.horizontalInset + CGFloat(startCol) * state.cellWidth
                let runW = CGFloat(col - startCol) * state.cellWidth
                ctx.setFillColor(MacTerminalTheme.nsColor(from: runBg).cgColor)
                ctx.fill(CGRect(x: runX, y: rowY, width: ceil(runW + 0.5), height: ceil(state.cellHeight + 0.5)))
            }

            if let sel = activeSelection {
                let norm = sel.normalized
                if absRow >= norm.start.absoluteRow && absRow <= norm.end.absoluteRow {
                    let sCol = (absRow == norm.start.absoluteRow) ? norm.start.col : 0
                    let eCol = (absRow == norm.end.absoluteRow) ? min(max(0, count - 1), norm.end.col) : max(0, count - 1)
                    if sCol <= eCol {
                        let sx = state.horizontalInset + CGFloat(sCol) * state.cellWidth
                        let sw = CGFloat(eCol - sCol + 1) * state.cellWidth
                        ctx.setFillColor(MacTerminalTheme.selectionNSColor.withAlphaComponent(0.85).cgColor)
                        ctx.fill(CGRect(x: sx, y: rowY, width: ceil(sw + 0.5), height: ceil(state.cellHeight + 0.5)))
                    }
                }
            }

            if let hovered = hoveredToken, hovered.absoluteRow == absRow {
                let hx = state.horizontalInset + CGFloat(hovered.startCol) * state.cellWidth
                let hw = CGFloat(hovered.endCol - hovered.startCol + 1) * state.cellWidth
                let underlineColor = (hovered.token.kind == .url
                    ? MacTerminalTheme.linkUnderlineNSColor
                    : MacTerminalTheme.commitUnderlineNSColor)
                    .withAlphaComponent(isCommandModifierDown ? 1.0 : 0.6)
                ctx.setFillColor(underlineColor.cgColor)
                ctx.fill(CGRect(
                    x: hx,
                    y: rowY + state.cellHeight - 1.5,
                    width: hw,
                    height: isCommandModifierDown ? 1.5 : 1.0
                ))
            }

            if engine.cursorVisible && absRow == cursorAbsRow && !imeBuffer.hasMarkedText {
                let cursorX = state.horizontalInset + CGFloat(engine.cursorCol) * state.cellWidth
                let cursorRect = CGRect(
                    x: cursorX,
                    y: rowY,
                    width: max(2, state.cellWidth),
                    height: state.cellHeight
                )
                if state.isFocused {
                    if state.cursorBlinkOn {
                        ctx.setFillColor(MacTerminalTheme.cursorNSColor.withAlphaComponent(0.85).cgColor)
                        ctx.fill(cursorRect)
                    }
                } else {
                    ctx.setStrokeColor(MacTerminalTheme.cursorNSColor.withAlphaComponent(0.75).cgColor)
                    ctx.setLineWidth(1.25)
                    ctx.stroke(cursorRect.insetBy(dx: 0.75, dy: 0.75))
                }
            }
        }

        // 2. CoreText foreground glyph pass (unflipped CG coordinates for CTLineDraw).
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
            let isCursorRow = engine.cursorVisible
                && state.isFocused
                && state.cursorBlinkOn
                && !imeBuffer.hasMarkedText
                && absRow == cursorAbsRow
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

                let underCursor = isCursorRow && col == engine.cursorCol
                let isFastASCII = cell.width == 1 && cell.extended == nil && cell.scalar >= 0x20 && cell.scalar <= 0x7E

                if isFastASCII && !underCursor {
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
                            if col + 2 < count && cells[col + 1].isBlankSpace && cells[col + 2].isBlankSpace {
                                break
                            }
                        }
                        if let uni = Unicode.Scalar(c.scalar) {
                            text.unicodeScalars.append(uni)
                        }
                        col += 1
                    }
                    let originX = state.horizontalInset + CGFloat(startCol) * state.cellWidth
                    drawCTRun(
                        text: text,
                        attributes: runAttrs,
                        underFilledCursor: false,
                        originX: originX,
                        baselineY: baselineY,
                        in: ctx
                    )
                } else {
                    let originX = state.horizontalInset + CGFloat(col) * state.cellWidth
                    drawCTRun(
                        text: cell.displayString,
                        attributes: cell.attributes,
                        underFilledCursor: underCursor,
                        originX: originX,
                        baselineY: baselineY,
                        in: ctx
                    )
                    col += max(1, Int(cell.width))
                }
            }
        }

        ctx.restoreGState()

        // 3. Inline IME composing (marked) text overlay anchored at the cursor.
        if imeBuffer.hasMarkedText && cursorAbsRow >= firstRow && cursorAbsRow <= lastRow {
            drawMarkedTextOverlay(
                markedText: imeBuffer.markedText,
                state: state,
                cursorAbsRow: cursorAbsRow,
                baselineOffsetFromRowTop: baselineOffsetFromRowTop,
                in: ctx
            )
        }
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
        let font: NSFont
        switch (attributes.isBold, attributes.isItalic) {
        case (true, true): font = boldItalicFont
        case (true, false): font = boldFont
        case (false, true): font = italicFont
        case (false, false): font = regularFont
        }

        let fgColor: NSColor
        if underFilledCursor {
            fgColor = MacTerminalTheme.backgroundNSColor
        } else {
            let resolved = attributes.resolvedColors()
            fgColor = MacTerminalTheme.nsColor(from: resolved.foreground, alpha: attributes.isDim ? 0.62 : 1.0)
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

    private func drawMarkedTextOverlay(
        markedText: String,
        state: MacTerminalRenderState,
        cursorAbsRow: Int,
        baselineOffsetFromRowTop: CGFloat,
        in ctx: CGContext
    ) {
        let attrs: [NSAttributedString.Key: Any] = [
            .font: regularFont,
            .foregroundColor: MacTerminalTheme.imeTextNSColor,
            .underlineStyle: NSUnderlineStyle.single.rawValue,
        ]
        let attrStr = NSAttributedString(string: markedText, attributes: attrs)
        let ctLine = CTLineCreateWithAttributedString(attrStr)
        let lineWidth = ceil(CGFloat(CTLineGetTypographicBounds(ctLine, nil, nil, nil)))

        let padX: CGFloat = 3
        let boxWidth = max(state.cellWidth, lineWidth + padX * 2)
        let maxOriginX = max(state.horizontalInset, bounds.width - boxWidth - 4)
        let originX = min(maxOriginX, state.horizontalInset + CGFloat(state.engine.cursorCol) * state.cellWidth)
        let rowY = state.verticalInset + CGFloat(cursorAbsRow) * state.cellHeight - state.scrollOffsetY
        let boxRect = CGRect(x: originX, y: rowY, width: boxWidth, height: state.cellHeight)

        let cornerRadius = min(3.0, min(boxRect.width, boxRect.height) * 0.45)
        let path = CGPath(roundedRect: boxRect, cornerWidth: cornerRadius, cornerHeight: cornerRadius, transform: nil)
        ctx.saveGState()
        ctx.addPath(path)
        ctx.setFillColor(MacTerminalTheme.imeBackgroundNSColor.cgColor)
        ctx.fillPath()
        ctx.addPath(path)
        ctx.setStrokeColor(MacTerminalTheme.imeBorderNSColor.cgColor)
        ctx.setLineWidth(1.0)
        ctx.strokePath()
        ctx.restoreGState()

        ctx.saveGState()
        ctx.textMatrix = .identity
        ctx.translateBy(x: 0, y: bounds.height)
        ctx.scaleBy(x: 1, y: -1)
        let baselineY = bounds.height - (rowY + baselineOffsetFromRowTop)
        ctx.textPosition = CGPoint(x: originX + padX, y: baselineY)
        CTLineDraw(ctLine, ctx)
        ctx.restoreGState()
    }
}
#endif
