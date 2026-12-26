#if canImport(UIKit)
import AVFoundation
import CoreGraphics
import CoreMedia
import CoreVideo
import Foundation
import PocketAgentCore
import SwiftUI
import UIKit
#if canImport(AVKit)
import AVKit
#endif

/// Renders strictly fixed, privacy-minimal `PiPStatusDisplaySnapshot` cards into an
/// in-memory `CVPixelBuffer` -> `CMSampleBuffer` for `AVSampleBufferDisplayLayer` (`PA-358`).
///
/// Never captures screen pixels, terminal output, prompts, commands, or note content.
public enum PiPStatusCanvasRenderer {
    public static let canvasWidth = 480
    public static let canvasHeight = 160

    public static func makeSampleBuffer(
        for snapshot: PiPStatusDisplaySnapshot,
        presentationTime: CMTime
    ) -> CMSampleBuffer? {
        var pixelBufferOut: CVPixelBuffer?
        let attrs: [CFString: Any] = [
            kCVPixelBufferCGImageCompatibilityKey: true,
            kCVPixelBufferCGBitmapContextCompatibilityKey: true,
            kCVPixelBufferIOSurfacePropertiesKey: [:] as [CFString: Any],
        ]
        let status = CVPixelBufferCreate(
            kCFAllocatorDefault,
            canvasWidth,
            canvasHeight,
            kCVPixelFormatType_32BGRA,
            attrs as CFDictionary,
            &pixelBufferOut
        )
        guard status == kCVReturnSuccess, let pixelBuffer = pixelBufferOut else {
            return nil
        }

        CVPixelBufferLockBaseAddress(pixelBuffer, [])
        defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, []) }

        guard let baseAddress = CVPixelBufferGetBaseAddress(pixelBuffer) else {
            return nil
        }
        let bytesPerRow = CVPixelBufferGetBytesPerRow(pixelBuffer)
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGBitmapInfo.byteOrder32Little.rawValue
            | CGImageAlphaInfo.premultipliedFirst.rawValue

        guard let ctx = CGContext(
            data: baseAddress,
            width: canvasWidth,
            height: canvasHeight,
            bitsPerComponent: 8,
            bytesPerRow: bytesPerRow,
            space: colorSpace,
            bitmapInfo: bitmapInfo
        ) else {
            return nil
        }

        drawCard(in: ctx, snapshot: snapshot)

        var formatDescOut: CMVideoFormatDescription?
        let fmtStatus = CMVideoFormatDescriptionCreateForImageBuffer(
            allocator: kCFAllocatorDefault,
            imageBuffer: pixelBuffer,
            formatDescriptionOut: &formatDescOut
        )
        guard fmtStatus == noErr, let formatDesc = formatDescOut else {
            return nil
        }

        var timing = CMSampleTimingInfo(
            duration: CMTime(value: 1, timescale: 1),
            presentationTimeStamp: presentationTime,
            decodeTimeStamp: .invalid
        )
        var sampleBufferOut: CMSampleBuffer?
        let sbStatus = CMSampleBufferCreateReadyWithImageBuffer(
            allocator: kCFAllocatorDefault,
            imageBuffer: pixelBuffer,
            formatDescription: formatDesc,
            sampleTiming: &timing,
            sampleBufferOut: &sampleBufferOut
        )
        guard sbStatus == noErr, let sampleBuffer = sampleBufferOut else {
            return nil
        }

        if let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: true) {
            let dict = unsafeBitCast(CFArrayGetValueAtIndex(attachments, 0), to: CFMutableDictionary.self)
            CFDictionarySetValue(
                dict,
                Unmanaged.passUnretained(kCMSampleAttachmentKey_DisplayImmediately).toOpaque(),
                Unmanaged.passUnretained(kCFBooleanTrue).toOpaque()
            )
        }
        return sampleBuffer
    }

    private static func drawCard(in ctx: CGContext, snapshot: PiPStatusDisplaySnapshot) {
        let width = CGFloat(canvasWidth)
        let height = CGFloat(canvasHeight)
        let rect = CGRect(x: 0, y: 0, width: width, height: height)

        // Flip to UIKit top-left coordinates for clean UIKit string & shape drawing.
        ctx.saveGState()
        ctx.translateBy(x: 0, y: height)
        ctx.scaleBy(x: 1, y: -1)

        // Deep charcoal background matching PocketAgent's icon palette (`#0b0e13`).
        ctx.setFillColor(UIColor(red: 11.0 / 255.0, green: 14.0 / 255.0, blue: 19.0 / 255.0, alpha: 1.0).cgColor)
        ctx.fill(rect)

        let accentColor: UIColor
        switch snapshot.tone {
        case .approval:
            accentColor = UIColor(red: 224.0 / 255.0, green: 45.0 / 255.0, blue: 35.0 / 255.0, alpha: 1.0)
        case .running:
            accentColor = UIColor(red: 10.0 / 255.0, green: 102.0 / 255.0, blue: 1.0, alpha: 1.0)
        case .passed:
            accentColor = UIColor(red: 31.0 / 255.0, green: 168.0 / 255.0, blue: 85.0 / 255.0, alpha: 1.0)
        case .failed:
            accentColor = UIColor(red: 224.0 / 255.0, green: 45.0 / 255.0, blue: 35.0 / 255.0, alpha: 1.0)
        }

        // Subtle left accent stripe.
        ctx.setFillColor(accentColor.cgColor)
        let stripe = UIBezierPath(roundedRect: CGRect(x: 16, y: 24, width: 6, height: height - 48), cornerRadius: 3)
        ctx.addPath(stripe.cgPath)
        ctx.fillPath()

        // Status indicator dot + brand badge.
        let dotRect = CGRect(x: 38, y: 34, width: 14, height: 14)
        ctx.setFillColor(accentColor.cgColor)
        ctx.fillEllipse(in: dotRect)

        UIGraphicsPushContext(ctx)
        defer { UIGraphicsPopContext() }

        let brandAttrs: [NSAttributedString.Key: Any] = [
            .font: UIFont.systemFont(ofSize: 16, weight: .semibold),
            .foregroundColor: UIColor.white.withAlphaComponent(0.70),
        ]
        ("POCKETAGENT" as NSString).draw(at: CGPoint(x: 62, y: 31), withAttributes: brandAttrs)

        if snapshot.badgeCount > 0 {
            let badgeText = snapshot.badgeCount > 99 ? "99+" : "\(snapshot.badgeCount)"
            let badgeAttrs: [NSAttributedString.Key: Any] = [
                .font: UIFont.monospacedDigitSystemFont(ofSize: 16, weight: .bold),
                .foregroundColor: UIColor.white,
            ]
            let textSize = (badgeText as NSString).size(withAttributes: badgeAttrs)
            let pillWidth = max(34, textSize.width + 20)
            let pillRect = CGRect(x: width - pillWidth - 22, y: 26, width: pillWidth, height: 28)
            ctx.setFillColor(accentColor.cgColor)
            ctx.addPath(UIBezierPath(roundedRect: pillRect, cornerRadius: 14).cgPath)
            ctx.fillPath()
            (badgeText as NSString).draw(
                at: CGPoint(
                    x: pillRect.midX - textSize.width / 2,
                    y: pillRect.midY - textSize.height / 2
                ),
                withAttributes: badgeAttrs
            )
        }

        // Strictly fixed generic headline (e.g. "Coding Agent · Running 1m 20s", "Approval Needed").
        let headlineAttrs: [NSAttributedString.Key: Any] = [
            .font: UIFont.monospacedDigitSystemFont(ofSize: 27, weight: .bold),
            .foregroundColor: UIColor.white,
        ]
        let headlineRect = CGRect(x: 38, y: 64, width: width - 60, height: 38)
        (snapshot.headline as NSString).draw(
            with: headlineRect,
            options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine],
            attributes: headlineAttrs,
            context: nil
        )

        // Strictly fixed generic subtitle.
        let subtitleAttrs: [NSAttributedString.Key: Any] = [
            .font: UIFont.systemFont(ofSize: 18, weight: .medium),
            .foregroundColor: UIColor.white.withAlphaComponent(0.76),
        ]
        let subtitleRect = CGRect(x: 38, y: 108, width: width - 60, height: 28)
        (snapshot.subtitle as NSString).draw(
            with: subtitleRect,
            options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine],
            attributes: subtitleAttrs,
            context: nil
        )

        ctx.restoreGState()
    }
}

/// Manages `FreeDev` + `PaidRelease` system Picture-in-Picture floating mini-monitor
/// rendered purely from an in-memory `AVSampleBufferDisplayLayer` status canvas (`PA-358`).
///
/// Privacy & lifecycle invariants:
/// - Opt-in only (never auto-starts without an explicit user tap).
/// - Renders strictly fixed generic labels (`"Coding Agent · Running 1m 20s"`,
///   `"Approval Needed"`, `"CI Build · Running/Failed/Passed"`) — never screen content,
///   terminal logs, commands, diffs, prompts, or titles.
/// - Immediately stops and tears down when idle, App Lock activates, user logs out,
///   or active server switches/deletes.
@MainActor
public final class PiPStatusMonitor: NSObject, ObservableObject {
    public static let shared = PiPStatusMonitor()

    public static var isSupportedOnCurrentDevice: Bool {
        #if canImport(AVKit)
        return AVPictureInPictureController.isPictureInPictureSupported()
        #else
        return false
        #endif
    }

    @Published public private(set) var isActive = false
    @Published public private(set) var canStart = false
    @Published public private(set) var currentSnapshot: PiPStatusDisplaySnapshot?

    public private(set) var stateMachine: PiPStatusStateMachine

    #if canImport(AVKit)
    private let displayLayer = AVSampleBufferDisplayLayer()
    private var pipController: AVPictureInPictureController?
    private weak var hostedLayerSuperview: UIView?
    #endif

    private var refreshTask: Task<Void, Never>?
    private var startAttemptTask: Task<Void, Never>?
    private var frameIndex: Int64 = 0
    private var hasConfiguredController = false

    public init(isSupported: Bool = PiPStatusMonitor.isSupportedOnCurrentDevice) {
        self.stateMachine = PiPStatusStateMachine(isSupported: isSupported)
        super.init()
        #if canImport(AVKit)
        displayLayer.videoGravity = .resizeAspect
        #endif
        syncPublishedFlags()
    }

    /// Attaches the invisible 1×1 `AVSampleBufferDisplayLayer` host view inside the
    /// active window hierarchy so iOS allows starting system PiP on demand.
    public func attachHostView(_ view: UIView) {
        #if canImport(AVKit)
        guard Self.isSupportedOnCurrentDevice else { return }
        if hostedLayerSuperview !== view {
            displayLayer.removeFromSuperlayer()
            displayLayer.frame = CGRect(x: 0, y: 0, width: 1, height: 1)
            view.layer.addSublayer(displayLayer)
            hostedLayerSuperview = view
        }
        configureControllerIfNeeded()
        #else
        _ = view
        #endif
    }

    public func detachHostView(_ view: UIView) {
        #if canImport(AVKit)
        guard hostedLayerSuperview === view else { return }
        stopImmediately()
        displayLayer.removeFromSuperlayer()
        hostedLayerSuperview = nil
        #else
        _ = view
        #endif
    }

    /// User-initiated opt-in toggle from `LiveStatusPillView`, Agents header, or bridge.
    @discardableResult
    public func setOptedIn(_ active: Bool) -> Bool {
        _ = stateMachine.setOptedIn(active)
        reconcilePiP()
        return stateMachine.shouldRunPiP
    }

    public func toggle() {
        _ = setOptedIn(!stateMachine.shouldRunPiP)
    }

    public func setLocked(_ locked: Bool) {
        stateMachine.setLocked(locked)
        reconcilePiP()
    }

    public func setAuthenticated(_ authenticated: Bool) {
        stateMachine.setAuthenticated(authenticated)
        reconcilePiP()
    }

    public func applyStatus(_ payload: PiPStatusSyncPayload) {
        stateMachine.applyStatus(payload)
        reconcilePiP()
    }

    public func applyNavCounts(runningAgents: Int, pendingApprovals: Int, now: Date = Date()) {
        stateMachine.applyNavCounts(
            runningAgents: runningAgents,
            pendingApprovals: pendingApprovals,
            nowEpochSec: Int(now.timeIntervalSince1970)
        )
        reconcilePiP()
    }

    public func resetOnServerSwitchOrDelete() {
        stateMachine.resetOnServerSwitchOrDelete()
        reconcilePiP()
    }

    public func stopImmediately() {
        _ = stateMachine.setOptedIn(false)
        teardownPiPRuntime()
        syncPublishedFlags()
    }

    private func configureControllerIfNeeded() {
        #if canImport(AVKit)
        guard !hasConfiguredController, Self.isSupportedOnCurrentDevice else { return }
        hasConfiguredController = true
        let source = AVPictureInPictureController.ContentSource(
            sampleBufferDisplayLayer: displayLayer,
            playbackDelegate: self
        )
        let controller = AVPictureInPictureController(contentSource: source)
        controller.delegate = self
        controller.canStartPictureInPictureAutomaticallyFromInline = false
        controller.requiresLinearPlayback = true
        self.pipController = controller
        #endif
    }

    private func reconcilePiP() {
        syncPublishedFlags()
        guard stateMachine.shouldRunPiP else {
            teardownPiPRuntime()
            return
        }
        startOrRefreshPiP()
    }

    private func startOrRefreshPiP() {
        #if canImport(AVKit)
        guard Self.isSupportedOnCurrentDevice else {
            handleFailedStart()
            return
        }
        configureControllerIfNeeded()
        guard let controller = pipController else {
            handleFailedStart()
            return
        }
        AudioSessionManager.shared.setPiPPlaybackLease(true)
        renderCurrentFrame()
        startTickerIfNeeded()

        if !controller.isPictureInPictureActive, startAttemptTask == nil {
            // Delay briefly so AVSampleBufferDisplayLayer digests the first sample buffer
            // before AVPictureInPictureController reports `isPictureInPicturePossible`.
            // If PiP still cannot start, tear down cleanly so `isActive` never reports a
            // failed start as active.
            startAttemptTask = Task { @MainActor [weak self] in
                for delayNs in [UInt64(80_000_000), UInt64(160_000_000)] {
                    try? await Task.sleep(nanoseconds: delayNs)
                    guard !Task.isCancelled, let self else { return }
                    guard self.stateMachine.shouldRunPiP else {
                        self.startAttemptTask = nil
                        return
                    }
                    self.renderCurrentFrame()
                    guard let ctrl = self.pipController else {
                        self.startAttemptTask = nil
                        self.handleFailedStart()
                        return
                    }
                    if ctrl.isPictureInPictureActive {
                        self.startAttemptTask = nil
                        return
                    }
                    if ctrl.isPictureInPicturePossible {
                        self.startAttemptTask = nil
                        ctrl.startPictureInPicture()
                        return
                    }
                }
                guard !Task.isCancelled, let self else { return }
                self.startAttemptTask = nil
                if self.pipController?.isPictureInPictureActive != true {
                    self.handleFailedStart()
                }
            }
        }
        #endif
    }

    private func handleFailedStart() {
        stateMachine.markFailedToStart()
        teardownPiPRuntime()
        syncPublishedFlags()
    }

    private func teardownPiPRuntime() {
        startAttemptTask?.cancel()
        startAttemptTask = nil
        refreshTask?.cancel()
        refreshTask = nil
        currentSnapshot = nil
        #if canImport(AVKit)
        if let controller = pipController, controller.isPictureInPictureActive {
            controller.stopPictureInPicture()
        }
        displayLayer.sampleBufferRenderer.flush(removingDisplayedImage: true, completionHandler: nil)
        #endif
        AudioSessionManager.shared.setPiPPlaybackLease(false)
        isActive = false
    }

    private func startTickerIfNeeded() {
        guard refreshTask == nil else { return }
        refreshTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 1_000_000_000)
                guard !Task.isCancelled, let self else { break }
                guard self.stateMachine.shouldRunPiP else {
                    self.teardownPiPRuntime()
                    break
                }
                self.renderCurrentFrame()
            }
        }
    }

    private func renderCurrentFrame() {
        let nowSec = Int(Date().timeIntervalSince1970)
        guard let snapshot = stateMachine.displaySnapshot(nowEpochSec: nowSec) else {
            teardownPiPRuntime()
            return
        }
        currentSnapshot = snapshot
        #if canImport(AVKit)
        if displayLayer.sampleBufferRenderer.status == .failed {
            displayLayer.sampleBufferRenderer.flush()
        }
        frameIndex += 1
        let pts = CMTime(value: frameIndex, timescale: 1)
        if let sampleBuffer = PiPStatusCanvasRenderer.makeSampleBuffer(
            for: snapshot,
            presentationTime: pts
        ) {
            displayLayer.sampleBufferRenderer.enqueue(sampleBuffer)
        }
        #endif
    }

    private func syncPublishedFlags() {
        canStart = stateMachine.canStartPiP
        #if canImport(AVKit)
        isActive = stateMachine.isEffectivelyActive
        #else
        isActive = false
        #endif
        if !stateMachine.shouldRunPiP {
            currentSnapshot = nil
        }
    }
}

#if canImport(AVKit)
extension PiPStatusMonitor: AVPictureInPictureSampleBufferPlaybackDelegate {
    public nonisolated func pictureInPictureController(
        _ pictureInPictureController: AVPictureInPictureController,
        setPlaying playing: Bool
    ) {
        // Status monitor is continuously live while opted in; no media pause state.
    }

    public nonisolated func pictureInPictureControllerTimeRangeForPlayback(
        _ pictureInPictureController: AVPictureInPictureController
    ) -> CMTimeRange {
        CMTimeRange(start: .zero, duration: .positiveInfinity)
    }

    public nonisolated func pictureInPictureControllerIsPlaybackPaused(
        _ pictureInPictureController: AVPictureInPictureController
    ) -> Bool {
        false
    }

    public nonisolated func pictureInPictureController(
        _ pictureInPictureController: AVPictureInPictureController,
        didTransitionToRenderSize newRenderSize: CMVideoDimensions
    ) {
        Task { @MainActor [weak self] in
            self?.renderCurrentFrame()
        }
    }

    public nonisolated func pictureInPictureController(
        _ pictureInPictureController: AVPictureInPictureController,
        skipByInterval skipInterval: CMTime,
        completion completionHandler: @escaping () -> Void
    ) {
        completionHandler()
    }
}

extension PiPStatusMonitor: AVPictureInPictureControllerDelegate {
    public nonisolated func pictureInPictureControllerDidStartPictureInPicture(
        _ pictureInPictureController: AVPictureInPictureController
    ) {
        Task { @MainActor [weak self] in
            guard let self else { return }
            self.startAttemptTask?.cancel()
            self.startAttemptTask = nil
            guard self.stateMachine.markDidStart() else {
                self.teardownPiPRuntime()
                self.syncPublishedFlags()
                return
            }
            self.syncPublishedFlags()
            self.renderCurrentFrame()
        }
    }

    public nonisolated func pictureInPictureController(
        _ pictureInPictureController: AVPictureInPictureController,
        failedToStartPictureInPictureWithError error: Error
    ) {
        Task { @MainActor [weak self] in
            self?.handleFailedStart()
        }
    }

    public nonisolated func pictureInPictureControllerDidStopPictureInPicture(
        _ pictureInPictureController: AVPictureInPictureController
    ) {
        Task { @MainActor [weak self] in
            guard let self else { return }
            self.stateMachine.markDidStop()
            self.teardownPiPRuntime()
            self.syncPublishedFlags()
        }
    }

    public nonisolated func pictureInPictureController(
        _ pictureInPictureController: AVPictureInPictureController,
        restoreUserInterfaceForPictureInPictureStopWithCompletionHandler completionHandler: @escaping (Bool) -> Void
    ) {
        completionHandler(true)
    }
}
#endif

/// Unobtrusive 1×1 host view anchoring `PiPStatusMonitor.shared`'s `AVSampleBufferDisplayLayer`
/// inside the active window hierarchy without blocking touches or accessibility.
public struct PiPStatusHostView: UIViewRepresentable {
    public init() {}

    public func makeUIView(context: Context) -> PiPAnchorUIView {
        let view = PiPAnchorUIView(frame: CGRect(x: 0, y: 0, width: 1, height: 1))
        view.backgroundColor = .clear
        view.alpha = 0.01
        view.isUserInteractionEnabled = false
        view.isAccessibilityElement = false
        return view
    }

    public func updateUIView(_ uiView: PiPAnchorUIView, context: Context) {
        if uiView.window != nil {
            PiPStatusMonitor.shared.attachHostView(uiView)
        }
    }

    public static func dismantleUIView(_ uiView: PiPAnchorUIView, coordinator: ()) {
        PiPStatusMonitor.shared.detachHostView(uiView)
    }

    @MainActor
    public final class PiPAnchorUIView: UIView {
        public override func didMoveToWindow() {
            super.didMoveToWindow()
            if window != nil {
                PiPStatusMonitor.shared.attachHostView(self)
            } else {
                PiPStatusMonitor.shared.detachHostView(self)
            }
        }
    }
}
#endif
