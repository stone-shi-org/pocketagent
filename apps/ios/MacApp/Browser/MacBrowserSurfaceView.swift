#if os(macOS)
import AppKit
import CoreGraphics
import Foundation
import PocketAgentCore
import QuartzCore
import SwiftUI

// MARK: - Weak DisplayLink Proxy

@MainActor
private final class WeakBrowserDisplayLinkProxy: NSObject {
    weak var target: MacBrowserSurfaceNSView?

    init(target: MacBrowserSurfaceNSView) {
        self.target = target
        super.init()
    }

    @objc func step(_ link: CADisplayLink) {
        target?.handleDisplayLink(link)
    }
}

// MARK: - SwiftUI Bridge (`NSViewRepresentable`)

/// Hardware-composited 60 fps AppKit screencast surface for `MacNativeBrowserView` (`PA-424`).
///
/// Privacy & security invariants:
/// - **Strictly memory-only**: decodes JPEG bytes directly into a transient `CGImage`
///   bound to a single `CALayer` (`frameLayer.contents`). Never writes frames to disk,
///   `URLCache`, `NSCache`, or logs.
/// - **Immediate wipe**: `clearFrameImmediately()` zeroes `pendingFrame`, `frameLayer.contents`,
///   `currentImagePixelSize`, and `MacBrowserIMEBuffer`, resigns first responder, and stops
///   `CADisplayLink` on App Lock, logout, server switch, deletion, or view dismissal.
/// - **Explicit manual input only**: forwards pointer hover/click/drag, scroll wheel,
///   keyboard/IME, and clipboard shortcuts strictly while unlocked.
struct MacBrowserSurfaceRepresentable: NSViewRepresentable {
    let frame: NativeBrowserFrame?
    let zoomScale: Double
    let panOffset: NativeBrowserPoint
    let isLocked: Bool
    let focusRequestToken: Int
    let releaseFocusToken: Int
    @Binding var isInputCaptured: Bool

    let onMouseEvent: (NativeBrowserMouseEvent, NativeBrowserPoint, NativeBrowserSize, NativeBrowserSize?, NativeBrowserMouseButton, Int?, Int) -> Void
    let onWheel: (NativeBrowserPoint, Double, Double, NativeBrowserSize, NativeBrowserSize?, Int) -> Void
    let onZoomPanChanged: (Double, NativeBrowserPoint, NativeBrowserSize, NativeBrowserSize?) -> Void
    let onInsertText: (String) -> Void
    let onKeyPair: (String, String, Int?, String?, Int) -> Void
    let onClipboardShortcut: (String, String, Int, Int) -> Void
    let onPasteShortcut: () -> Void
    let onLocalCommand: (MacBrowserLocalCommand) -> Void
    let onVisibilityChanged: (Bool) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    func makeNSView(context: Context) -> MacBrowserSurfaceNSView {
        let view = MacBrowserSurfaceNSView()
        context.coordinator.bind(to: view)
        return view
    }

    func updateNSView(_ nsView: MacBrowserSurfaceNSView, context: Context) {
        context.coordinator.parent = self
        context.coordinator.syncState(to: nsView)
    }

    static func dismantleNSView(_ nsView: MacBrowserSurfaceNSView, coordinator: Coordinator) {
        nsView.teardown()
    }

    @MainActor
    final class Coordinator {
        var parent: MacBrowserSurfaceRepresentable
        private var lastFocusToken: Int
        private var lastReleaseToken: Int

        init(parent: MacBrowserSurfaceRepresentable) {
            self.parent = parent
            self.lastFocusToken = parent.focusRequestToken
            self.lastReleaseToken = parent.releaseFocusToken
        }

        func bind(to view: MacBrowserSurfaceNSView) {
            view.onMouseEvent = { [weak self] event, pt, vp, content, btn, clicks, mods in
                self?.parent.onMouseEvent(event, pt, vp, content, btn, clicks, mods)
            }
            view.onWheel = { [weak self] pt, dx, dy, vp, content, mods in
                self?.parent.onWheel(pt, dx, dy, vp, content, mods)
            }
            view.onZoomPanChanged = { [weak self] scale, pan, vp, content in
                self?.parent.onZoomPanChanged(scale, pan, vp, content)
            }
            view.onInsertText = { [weak self] text in
                self?.parent.onInsertText(text)
            }
            view.onKeyPair = { [weak self] key, code, keyCode, text, mods in
                self?.parent.onKeyPair(key, code, keyCode, text, mods)
            }
            view.onClipboardShortcut = { [weak self] key, code, keyCode, mods in
                self?.parent.onClipboardShortcut(key, code, keyCode, mods)
            }
            view.onPasteShortcut = { [weak self] in
                self?.parent.onPasteShortcut()
            }
            view.onLocalCommand = { [weak self] cmd in
                self?.parent.onLocalCommand(cmd)
            }
            view.onVisibilityChanged = { [weak self] visible in
                self?.parent.onVisibilityChanged(visible)
            }
            view.onCaptureStateChanged = { [weak self] captured in
                DispatchQueue.main.async {
                    guard let self else { return }
                    if self.parent.isInputCaptured != captured {
                        self.parent.isInputCaptured = captured
                    }
                }
            }
            syncState(to: view)
        }

        func syncState(to view: MacBrowserSurfaceNSView) {
            view.setLocked(parent.isLocked)

            if parent.isLocked || parent.frame == nil {
                view.clearFrameImmediately()
            } else if let frame = parent.frame {
                view.enqueueFrame(frame)
            }

            view.applyViewportTransform(zoomScale: parent.zoomScale, panOffset: parent.panOffset)

            if parent.focusRequestToken != lastFocusToken {
                lastFocusToken = parent.focusRequestToken
                if !parent.isLocked {
                    view.focusCanvas()
                }
            }

            if parent.releaseFocusToken != lastReleaseToken {
                lastReleaseToken = parent.releaseFocusToken
                view.releaseCanvasFocus()
            }
        }
    }
}

// MARK: - 60 fps AppKit CALayer Canvas + Pointer / Scroll / IME Responder

@MainActor
final class MacBrowserSurfaceNSView: NSView, @preconcurrency NSTextInputClient {
    var onMouseEvent: ((NativeBrowserMouseEvent, NativeBrowserPoint, NativeBrowserSize, NativeBrowserSize?, NativeBrowserMouseButton, Int?, Int) -> Void)?
    var onWheel: ((NativeBrowserPoint, Double, Double, NativeBrowserSize, NativeBrowserSize?, Int) -> Void)?
    var onZoomPanChanged: ((Double, NativeBrowserPoint, NativeBrowserSize, NativeBrowserSize?) -> Void)?
    var onInsertText: ((String) -> Void)?
    var onKeyPair: ((String, String, Int?, String?, Int) -> Void)?
    var onClipboardShortcut: ((String, String, Int, Int) -> Void)?
    var onPasteShortcut: (() -> Void)?
    var onLocalCommand: ((MacBrowserLocalCommand) -> Void)?
    var onVisibilityChanged: ((Bool) -> Void)?
    var onCaptureStateChanged: ((Bool) -> Void)?

    private let frameLayer = CALayer()
    private var trackingAreaRef: NSTrackingArea?
    nonisolated(unsafe) private var displayLink: CADisplayLink?
    nonisolated(unsafe) private var windowScreenObserver: NSObjectProtocol?
    nonisolated(unsafe) private var windowOcclusionObserver: NSObjectProtocol?
    nonisolated(unsafe) private var windowResignKeyObserver: NSObjectProtocol?

    private var isLocked: Bool = false
    private var isTornDown: Bool = false
    private var pendingFrame: NativeBrowserFrame?
    private var lastEnqueuedSequence: UInt64 = 0
    private var lastRenderedSequence: UInt64 = 0
    private var currentImagePixelSize: NativeBrowserSize?
    private var currentZoom: Double = NativeBrowserProtocolConstants.minZoomScale
    private var currentPan: NativeBrowserPoint = .zero
    private var lastHoverSentAt: TimeInterval = 0
    private var activeDragButton: NativeBrowserMouseButton?
    private var isPanningZoomedCanvas: Bool = false
    private var panStartPoint: NSPoint = .zero
    private var panStartOffset: NativeBrowserPoint = .zero
    private var imeBuffer = MacBrowserIMEBuffer()

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.backgroundColor = NSColor(
            srgbRed: 0x10 / 255.0,
            green: 0x13 / 255.0,
            blue: 0x18 / 255.0,
            alpha: 1.0
        ).cgColor
        layer?.masksToBounds = true

        frameLayer.contentsGravity = .resize
        frameLayer.magnificationFilter = .linear
        frameLayer.minificationFilter = .trilinear
        frameLayer.isOpaque = true
        layer?.addSublayer(frameLayer)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    deinit {
        displayLink?.invalidate()
        if let token = windowScreenObserver {
            NotificationCenter.default.removeObserver(token)
        }
        if let token = windowOcclusionObserver {
            NotificationCenter.default.removeObserver(token)
        }
        if let token = windowResignKeyObserver {
            NotificationCenter.default.removeObserver(token)
        }
    }

    // Use top-left origin `(0, 0)` to match Chromium CSS layout coordinates directly.
    override var isFlipped: Bool { true }
    override var isOpaque: Bool { true }
    override var acceptsFirstResponder: Bool { !isLocked && !isTornDown }

    override func becomeFirstResponder() -> Bool {
        guard !isLocked, !isTornDown else { return false }
        let ok = super.becomeFirstResponder()
        if ok {
            onCaptureStateChanged?(true)
        }
        return ok
    }

    override func resignFirstResponder() -> Bool {
        let ok = super.resignFirstResponder()
        if ok {
            resetIME()
            onCaptureStateChanged?(false)
        }
        return ok
    }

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
        windowOcclusionObserver = nc.addObserver(
            forName: NSWindow.didChangeOcclusionStateNotification,
            object: window,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, !self.isTornDown, !self.isLocked, let win = self.window else { return }
                let isVisible = win.occlusionState.contains(.visible) && !win.isMiniaturized
                self.onVisibilityChanged?(isVisible)
            }
        }
        windowResignKeyObserver = nc.addObserver(
            forName: NSWindow.didResignKeyNotification,
            object: window,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.activeDragButton = nil
                self?.isPanningZoomedCanvas = false
            }
        }

        frameLayer.contentsScale = window.backingScaleFactor
        startDisplayLink()
        layoutFrameLayer()
    }

    override func layout() {
        super.layout()
        if let scale = window?.backingScaleFactor {
            frameLayer.contentsScale = scale
        }
        layoutFrameLayer()
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let existing = trackingAreaRef {
            removeTrackingArea(existing)
            trackingAreaRef = nil
        }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.mouseMoved, .mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        trackingAreaRef = area
    }

    // MARK: - Lifecycle & Strictly Memory-Only Frame Management

    func setLocked(_ locked: Bool) {
        guard isLocked != locked else { return }
        isLocked = locked
        if locked {
            clearFrameImmediately()
            resetIME()
            releaseCanvasFocus()
            stopDisplayLink()
        } else if window != nil && !isTornDown {
            startDisplayLink()
        }
    }

    func enqueueFrame(_ frame: NativeBrowserFrame) {
        guard !isLocked, !isTornDown else { return }
        guard frame.sequence != lastEnqueuedSequence else { return }
        lastEnqueuedSequence = frame.sequence
        pendingFrame = frame
        if displayLink == nil && window != nil {
            startDisplayLink()
        }
        // If no display link is attached yet (e.g. initial frame during sheet animation),
        // present immediately so frame 0 renders without waiting.
        if lastRenderedSequence == 0 {
            presentPendingFrameIfNeeded()
        }
    }

    func clearFrameImmediately() {
        pendingFrame = nil
        lastEnqueuedSequence = 0
        lastRenderedSequence = 0
        currentImagePixelSize = nil
        activeDragButton = nil
        isPanningZoomedCanvas = false
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        frameLayer.contents = nil
        CATransaction.commit()
    }

    func applyViewportTransform(zoomScale: Double, panOffset: NativeBrowserPoint) {
        let changed = abs(currentZoom - zoomScale) > 0.0001
            || abs(currentPan.x - panOffset.x) > 0.1
            || abs(currentPan.y - panOffset.y) > 0.1
        currentZoom = zoomScale
        currentPan = panOffset
        if changed {
            layoutFrameLayer()
        }
    }

    func focusCanvas() {
        guard !isLocked, !isTornDown, let window else { return }
        if window.firstResponder !== self {
            _ = window.makeFirstResponder(self)
        }
    }

    func releaseCanvasFocus() {
        resetIME()
        if window?.firstResponder === self {
            window?.makeFirstResponder(nil)
        }
    }

    func teardown() {
        isTornDown = true
        stopDisplayLink()
        removeWindowObservers()
        clearFrameImmediately()
        resetIME()
        if window?.firstResponder === self {
            window?.makeFirstResponder(nil)
        }
        onMouseEvent = nil
        onWheel = nil
        onZoomPanChanged = nil
        onInsertText = nil
        onKeyPair = nil
        onClipboardShortcut = nil
        onPasteShortcut = nil
        onLocalCommand = nil
        onVisibilityChanged = nil
        onCaptureStateChanged = nil
    }

    // MARK: - 60 fps CADisplayLink Frame Presentation

    private func startDisplayLink() {
        guard displayLink == nil, !isTornDown, !isLocked, window != nil else { return }
        let proxy = WeakBrowserDisplayLinkProxy(target: self)
        let link = self.displayLink(target: proxy, selector: #selector(WeakBrowserDisplayLinkProxy.step(_:)))
        link.preferredFrameRateRange = CAFrameRateRange(minimum: 30, maximum: 60, preferred: 60)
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
        if let token = windowOcclusionObserver {
            nc.removeObserver(token)
            windowOcclusionObserver = nil
        }
        if let token = windowResignKeyObserver {
            nc.removeObserver(token)
            windowResignKeyObserver = nil
        }
    }

    func handleDisplayLink(_ link: CADisplayLink) {
        guard !isTornDown, !isLocked else { return }
        presentPendingFrameIfNeeded()
    }

    private func presentPendingFrameIfNeeded() {
        guard !isLocked, !isTornDown, let frame = pendingFrame else { return }
        pendingFrame = nil
        guard frame.sequence != lastRenderedSequence else { return }
        lastRenderedSequence = frame.sequence

        // Decode JPEG strictly in RAM into a transient CGImage (zero disk cache, zero logging).
        guard let rep = NSBitmapImageRep(data: frame.jpegData),
              let cgImage = rep.cgImage else {
            return
        }

        let pixelW = Double(cgImage.width)
        let pixelH = Double(cgImage.height)
        if pixelW > 0, pixelH > 0 {
            currentImagePixelSize = NativeBrowserSize(width: pixelW, height: pixelH)
        } else {
            currentImagePixelSize = NativeBrowserSize(
                width: frame.metadata.deviceWidth,
                height: frame.metadata.deviceHeight
            )
        }

        CATransaction.begin()
        CATransaction.setDisableActions(true)
        frameLayer.contents = cgImage
        layoutFrameLayer()
        CATransaction.commit()
    }

    private func layoutFrameLayer() {
        let vpSize = currentViewportSize()
        let contentSize = currentImagePixelSize ?? vpSize
        guard vpSize.width > 0, vpSize.height > 0,
              contentSize.width > 0, contentSize.height > 0 else {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            frameLayer.frame = bounds
            CATransaction.commit()
            return
        }
        let rect = NativeBrowserCoordinateTransform.renderedFrameRect(
            viewportSize: vpSize,
            contentSize: contentSize,
            zoomScale: currentZoom,
            panOffset: currentPan
        )
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        frameLayer.frame = CGRect(x: rect.left, y: rect.top, width: rect.width, height: rect.height)
        CATransaction.commit()
    }

    // MARK: - Pointer Hover, Click, Drag, Scroll Wheel & Pinch Zoom

    private func currentViewportSize() -> NativeBrowserSize {
        NativeBrowserSize(width: Double(bounds.width), height: Double(bounds.height))
    }

    private func viewportPoint(for event: NSEvent) -> NativeBrowserPoint {
        let loc = convert(event.locationInWindow, from: nil)
        return NativeBrowserPoint(x: Double(loc.x), y: Double(loc.y))
    }

    private func mapModifiers(_ flags: NSEvent.ModifierFlags) -> MacBrowserKeyModifiers {
        var out: MacBrowserKeyModifiers = []
        if flags.contains(.shift) { out.insert(.shift) }
        if flags.contains(.control) { out.insert(.control) }
        if flags.contains(.option) { out.insert(.option) }
        if flags.contains(.command) { out.insert(.command) }
        if flags.contains(.numericPad) { out.insert(.numericPad) }
        if flags.contains(.function) { out.insert(.function) }
        return out
    }

    override func mouseMoved(with event: NSEvent) {
        guard !isLocked, AppLockPolicy.allowsNativeBrowserInput(isLocked: isLocked) else { return }
        let now = ProcessInfo.processInfo.systemUptime
        guard MacBrowserInputMapper.shouldSendHoverMove(lastSentAt: lastHoverSentAt, now: now) else {
            return
        }
        lastHoverSentAt = now
        let pt = viewportPoint(for: event)
        let mods = mapModifiers(event.modifierFlags).cdpMask
        onMouseEvent?(.mouseMoved, pt, currentViewportSize(), currentImagePixelSize, .none, nil, mods)
    }

    override func mouseDown(with event: NSEvent) {
        guard !isLocked, AppLockPolicy.allowsNativeBrowserInput(isLocked: isLocked) else { return }
        focusCanvas()
        // Option+drag while zoomed pans the zoomed canvas locally without disturbing page clicks.
        if currentZoom > 1.02 && event.modifierFlags.contains(.option) {
            isPanningZoomedCanvas = true
            panStartPoint = convert(event.locationInWindow, from: nil)
            panStartOffset = currentPan
            return
        }
        handlePointerDown(event, button: .left)
    }

    override func mouseDragged(with event: NSEvent) {
        guard !isLocked, AppLockPolicy.allowsNativeBrowserInput(isLocked: isLocked) else { return }
        if isPanningZoomedCanvas {
            let loc = convert(event.locationInWindow, from: nil)
            let nextPan = NativeBrowserPoint(
                x: panStartOffset.x + Double(loc.x - panStartPoint.x),
                y: panStartOffset.y + Double(loc.y - panStartPoint.y)
            )
            onZoomPanChanged?(currentZoom, nextPan, currentViewportSize(), currentImagePixelSize)
            return
        }
        handlePointerDragged(event, button: .left)
    }

    override func mouseUp(with event: NSEvent) {
        guard !isLocked, AppLockPolicy.allowsNativeBrowserInput(isLocked: isLocked) else {
            activeDragButton = nil
            isPanningZoomedCanvas = false
            return
        }
        if isPanningZoomedCanvas {
            isPanningZoomedCanvas = false
            return
        }
        handlePointerUp(event, button: .left)
    }

    override func rightMouseDown(with event: NSEvent) {
        guard !isLocked, AppLockPolicy.allowsNativeBrowserInput(isLocked: isLocked) else { return }
        focusCanvas()
        handlePointerDown(event, button: .right)
    }

    override func rightMouseDragged(with event: NSEvent) {
        guard !isLocked, AppLockPolicy.allowsNativeBrowserInput(isLocked: isLocked) else { return }
        handlePointerDragged(event, button: .right)
    }

    override func rightMouseUp(with event: NSEvent) {
        guard !isLocked, AppLockPolicy.allowsNativeBrowserInput(isLocked: isLocked) else {
            activeDragButton = nil
            return
        }
        handlePointerUp(event, button: .right)
    }

    override func otherMouseDown(with event: NSEvent) {
        guard !isLocked, AppLockPolicy.allowsNativeBrowserInput(isLocked: isLocked) else { return }
        focusCanvas()
        let btn = MacBrowserInputMapper.mouseButton(forAppKitButtonNumber: event.buttonNumber)
        guard btn != .none else { return }
        handlePointerDown(event, button: btn)
    }

    override func otherMouseDragged(with event: NSEvent) {
        guard !isLocked, AppLockPolicy.allowsNativeBrowserInput(isLocked: isLocked) else { return }
        let btn = MacBrowserInputMapper.mouseButton(forAppKitButtonNumber: event.buttonNumber)
        guard btn != .none else { return }
        handlePointerDragged(event, button: btn)
    }

    override func otherMouseUp(with event: NSEvent) {
        guard !isLocked, AppLockPolicy.allowsNativeBrowserInput(isLocked: isLocked) else {
            activeDragButton = nil
            return
        }
        let btn = MacBrowserInputMapper.mouseButton(forAppKitButtonNumber: event.buttonNumber)
        guard btn != .none else { return }
        handlePointerUp(event, button: btn)
    }

    private func handlePointerDown(_ event: NSEvent, button: NativeBrowserMouseButton) {
        activeDragButton = button
        let pt = viewportPoint(for: event)
        let mods = mapModifiers(event.modifierFlags).cdpMask
        let clicks = MacBrowserInputMapper.clampClickCount(event.clickCount)
        onMouseEvent?(.mousePressed, pt, currentViewportSize(), currentImagePixelSize, button, clicks, mods)
    }

    private func handlePointerDragged(_ event: NSEvent, button: NativeBrowserMouseButton) {
        let pt = viewportPoint(for: event)
        let mods = mapModifiers(event.modifierFlags).cdpMask
        onMouseEvent?(.mouseMoved, pt, currentViewportSize(), currentImagePixelSize, activeDragButton ?? button, nil, mods)
    }

    private func handlePointerUp(_ event: NSEvent, button: NativeBrowserMouseButton) {
        let resolvedButton = activeDragButton ?? button
        activeDragButton = nil
        let pt = viewportPoint(for: event)
        let mods = mapModifiers(event.modifierFlags).cdpMask
        let clicks = MacBrowserInputMapper.clampClickCount(event.clickCount)
        onMouseEvent?(.mouseReleased, pt, currentViewportSize(), currentImagePixelSize, resolvedButton, clicks, mods)
    }

    override func scrollWheel(with event: NSEvent) {
        guard !isLocked, AppLockPolicy.allowsNativeBrowserInput(isLocked: isLocked) else { return }
        let delta = MacBrowserInputMapper.wheelDeltas(
            scrollingDeltaX: Double(event.scrollingDeltaX),
            scrollingDeltaY: Double(event.scrollingDeltaY),
            hasPreciseScrollingDeltas: event.hasPreciseScrollingDeltas
        )
        guard delta.x != 0 || delta.y != 0 else { return }
        let pt = viewportPoint(for: event)
        let mods = mapModifiers(event.modifierFlags).cdpMask
        onWheel?(pt, delta.x, delta.y, currentViewportSize(), currentImagePixelSize, mods)
    }

    override func magnify(with event: NSEvent) {
        guard !isLocked, AppLockPolicy.allowsNativeBrowserInput(isLocked: isLocked) else { return }
        let nextZoom = NativeBrowserCoordinateTransform.clampZoom(currentZoom * (1.0 + Double(event.magnification)))
        onZoomPanChanged?(nextZoom, currentPan, currentViewportSize(), currentImagePixelSize)
    }

    // MARK: - Keyboard, Shortcuts & Clipboard Forwarding

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        guard !isLocked,
              window?.firstResponder === self,
              event.type == .keyDown else {
            return super.performKeyEquivalent(with: event)
        }
        let snapshot = makeKeySnapshot(from: event)
        let action = MacBrowserInputMapper.mapKeyDown(
            snapshot,
            hasMarkedText: imeBuffer.hasMarkedText,
            isLocked: isLocked
        )
        switch action {
        case .clipboardCopy(let key, let code, let keyCode, let mods),
             .clipboardCut(let key, let code, let keyCode, let mods):
            if !snapshot.isRepeat {
                onClipboardShortcut?(key, code, keyCode, mods)
            }
            return true
        case .clipboardPaste:
            onPasteShortcut?()
            return true
        case .localCommand(let cmd):
            onLocalCommand?(cmd)
            return true
        case .keyPair(let key, let code, let keyCode, let text, let mods):
            onKeyPair?(key, code, keyCode, text, mods)
            return true
        case .interpretTextInput, .passthrough:
            return super.performKeyEquivalent(with: event)
        }
    }

    override func keyDown(with event: NSEvent) {
        guard !isLocked, AppLockPolicy.allowsNativeBrowserInput(isLocked: isLocked) else {
            resetIME()
            return
        }
        let snapshot = makeKeySnapshot(from: event)
        let action = MacBrowserInputMapper.mapKeyDown(
            snapshot,
            hasMarkedText: imeBuffer.hasMarkedText,
            isLocked: isLocked
        )
        switch action {
        case .keyPair(let key, let code, let keyCode, let text, let mods):
            onKeyPair?(key, code, keyCode, text, mods)
        case .clipboardCopy(let key, let code, let keyCode, let mods),
             .clipboardCut(let key, let code, let keyCode, let mods):
            if !snapshot.isRepeat {
                onClipboardShortcut?(key, code, keyCode, mods)
            }
        case .clipboardPaste:
            onPasteShortcut?()
        case .localCommand(let cmd):
            onLocalCommand?(cmd)
        case .interpretTextInput:
            imeBuffer.beginKeyDown()
            interpretKeyEvents([event])
        case .passthrough:
            super.keyDown(with: event)
        }
    }

    override func doCommand(by selector: Selector) {
        imeBuffer.markCommandHandled()
        guard !isLocked, AppLockPolicy.allowsNativeBrowserInput(isLocked: isLocked) else { return }
        switch selector {
        case #selector(NSResponder.insertNewline(_:)),
             #selector(NSResponder.insertLineBreak(_:)):
            onKeyPair?("Enter", "Enter", 13, "\r", 0)
        case #selector(NSResponder.deleteBackward(_:)):
            onKeyPair?("Backspace", "Backspace", 8, nil, 0)
        case #selector(NSResponder.deleteForward(_:)):
            onKeyPair?("Delete", "Delete", 46, nil, 0)
        case #selector(NSResponder.insertTab(_:)):
            onKeyPair?("Tab", "Tab", 9, nil, 0)
        case #selector(NSResponder.insertBacktab(_:)):
            onKeyPair?("Tab", "Tab", 9, nil, MacBrowserKeyModifiers.shift.cdpMask)
        case #selector(NSResponder.cancelOperation(_:)):
            if !imeBuffer.cancelCompositionIfActive() {
                onKeyPair?("Escape", "Escape", 27, nil, 0)
            }
        default:
            break
        }
    }

    private func makeKeySnapshot(from event: NSEvent) -> MacBrowserKeyEvent {
        MacBrowserKeyEvent(
            keyCode: event.keyCode,
            characters: event.characters ?? "",
            charactersIgnoringModifiers: event.charactersIgnoringModifiers ?? "",
            modifiers: mapModifiers(event.modifierFlags),
            isRepeat: event.isARepeat
        )
    }

    private func resetIME() {
        if imeBuffer.hasMarkedText {
            imeBuffer.reset()
            inputContext?.discardMarkedText()
        } else {
            imeBuffer.reset()
        }
    }

    // MARK: - NSTextInputClient (CJK & Dead-Key IME Support)

    func insertText(_ string: Any, replacementRange: NSRange) {
        guard !isLocked, AppLockPolicy.allowsNativeBrowserInput(isLocked: isLocked) else {
            resetIME()
            return
        }
        let raw = (string as? String) ?? (string as? NSAttributedString)?.string ?? ""
        guard let committed = imeBuffer.commitText(raw) else { return }
        if committed == "\n" || committed == "\r" {
            onKeyPair?("Enter", "Enter", 13, "\r", 0)
        } else {
            onInsertText?(committed)
        }
    }

    func setMarkedText(_ string: Any, selectedRange: NSRange, replacementRange: NSRange) {
        guard !isLocked else {
            resetIME()
            return
        }
        let raw = (string as? String) ?? (string as? NSAttributedString)?.string ?? ""
        imeBuffer.setMarkedText(raw, selectedRange: selectedRange)
    }

    func unmarkText() {
        imeBuffer.unmarkText()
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
        return NSAttributedString(string: slice.text)
    }

    func validAttributesForMarkedText() -> [NSAttributedString.Key] {
        [.underlineStyle, .foregroundColor, .backgroundColor]
    }

    func firstRect(forCharacterRange range: NSRange, actualRange: NSRangePointer?) -> NSRect {
        actualRange?.pointee = NSRange(location: 0, length: 0)
        guard let window else { return .zero }
        let anchorLocal = NSRect(x: bounds.midX, y: max(24, bounds.height - 60), width: 2, height: 18)
        let windowRect = convert(anchorLocal, to: nil)
        return window.convertToScreen(windowRect)
    }

    func characterIndex(for point: NSPoint) -> Int {
        NSNotFound
    }
}
#endif
