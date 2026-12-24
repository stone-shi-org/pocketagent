#if canImport(UIKit)
import Foundation
#if canImport(PencilKit)
import PencilKit
#endif
import PocketAgentCore
import SwiftUI
import UIKit

/// Presents the opt-in PA-336 PencilKit ink latency benchmark sheet on iPad.
///
/// Compiles cleanly even on targets/SDKs without `PencilKit`; when unavailable,
/// `isSupportedOnCurrentDevice` is `false` and `present` immediately completes
/// with `.cancelled(reason: .unavailable)`.
@MainActor
public enum NativeInkSheetPresenter {
    public static var isSupportedOnCurrentDevice: Bool {
        #if canImport(PencilKit)
        return UIDevice.current.userInterfaceIdiom == .pad
        #else
        return false
        #endif
    }

    @discardableResult
    public static func present(
        request: NativeInkRequest,
        from presenter: UIViewController,
        onComplete: @escaping @MainActor (NativeInkResultPayload) -> Void
    ) -> UIViewController? {
        #if canImport(PencilKit)
        guard isSupportedOnCurrentDevice else {
            onComplete(.cancelled(requestId: request.requestId, reason: .unavailable))
            return nil
        }

        let box = CompletionBox(onComplete: onComplete)
        weak var weakHost: UIViewController?

        let finish: @MainActor (NativeInkResultPayload) -> Void = { payload in
            box.beginFinish()
            if let host = weakHost, host.presentingViewController != nil, !host.isBeingDismissed {
                host.dismiss(animated: true) {
                    Task { @MainActor in
                        box.fire(payload)
                    }
                }
            } else {
                box.fire(payload)
            }
        }

        let sheetView = NativeInkSheetView(
            request: request,
            onDone: { payload in finish(payload) },
            onCancel: { reason in finish(.cancelled(requestId: request.requestId, reason: reason)) }
        )

        let host = NativeInkHostingController(rootView: sheetView) {
            box.fireIfNotFinishing(.cancelled(requestId: request.requestId, reason: .dismissed))
        }
        host.modalPresentationStyle = .fullScreen
        host.modalTransitionStyle = .coverVertical
        host.isModalInPresentation = true
        host.overrideUserInterfaceStyle = .light
        host.view.backgroundColor = .white
        weakHost = host

        presenter.present(host, animated: true)
        return host
        #else
        onComplete(.cancelled(requestId: request.requestId, reason: .unavailable))
        return nil
        #endif
    }
}

@MainActor
private final class CompletionBox {
    private var handler: (@MainActor (NativeInkResultPayload) -> Void)?
    private var isFinishing = false

    init(onComplete: @escaping @MainActor (NativeInkResultPayload) -> Void) {
        self.handler = onComplete
    }

    func beginFinish() {
        isFinishing = true
    }

    func fire(_ payload: NativeInkResultPayload) {
        isFinishing = true
        guard let handler else { return }
        self.handler = nil
        handler(payload)
    }

    func fireIfNotFinishing(_ payload: NativeInkResultPayload) {
        guard !isFinishing else { return }
        fire(payload)
    }
}

#if canImport(PencilKit)

@MainActor
private final class NativeInkHostingController<Content: View>: UIHostingController<Content> {
    private let onUnexpectedDismiss: @MainActor () -> Void

    init(rootView: Content, onUnexpectedDismiss: @escaping @MainActor () -> Void) {
        self.onUnexpectedDismiss = onUnexpectedDismiss
        super.init(rootView: rootView)
    }

    @available(*, unavailable)
    required init?(coder aDecoder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if isBeingDismissed || isMovingFromParent {
            onUnexpectedDismiss()
        }
    }
}

private enum NativeInkGuideStyle: CaseIterable {
    case blank
    case ruled
    case grid

    var next: NativeInkGuideStyle {
        switch self {
        case .blank: return .ruled
        case .ruled: return .grid
        case .grid: return .blank
        }
    }

    var symbolName: String {
        switch self {
        case .blank: return "rectangle"
        case .ruled: return "line.3.horizontal"
        case .grid: return "grid"
        }
    }

    var label: String {
        switch self {
        case .blank: return "Blank canvas"
        case .ruled: return "Ruled guide"
        case .grid: return "Grid guide"
        }
    }
}

/// Full-screen, light-themed PencilKit scratchpad sheet for side-by-side latency
/// benchmarking against `apps/web/src/components/InkNotebookView.tsx`.
///
/// Raw drawings live strictly in memory and are discarded on Cancel or Done.
public struct NativeInkSheetView: View {
    @Environment(\.displayScale) private var displayScale
    @StateObject private var controller = NativeInkCanvasController()

    private let request: NativeInkRequest
    private let onDone: (NativeInkResultPayload) -> Void
    private let onCancel: (NativeInkCancelReason) -> Void

    @State private var drawingPolicy: NativeInkDrawingPolicy
    @State private var guideStyle: NativeInkGuideStyle = .blank
    @State private var isExporting = false
    @State private var didFinish = false

    public init(
        request: NativeInkRequest,
        onDone: @escaping (NativeInkResultPayload) -> Void,
        onCancel: @escaping (NativeInkCancelReason) -> Void
    ) {
        self.request = request
        self.onDone = onDone
        self.onCancel = onCancel
        _drawingPolicy = State(initialValue: request.drawingPolicy)
    }

    public var body: some View {
        VStack(spacing: 0) {
            toolbar
            Divider()
                .overlay(PocketTheme.border)

            ZStack {
                PocketTheme.background
                if guideStyle != .blank {
                    NativeInkGuideOverlay(style: guideStyle)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }

                NativeInkCanvasRepresentable(
                    controller: controller,
                    drawingPolicy: drawingPolicy
                )

                if controller.isEmpty {
                    VStack(spacing: 6) {
                        Image(systemName: "pencil.tip.crop.circle")
                            .font(.system(size: 28, weight: .light))
                            .foregroundStyle(PocketTheme.textDim.opacity(0.6))
                        Text(
                            drawingPolicy == .pencilOnly
                                ? "Draw with Apple Pencil (finger input disabled)"
                                : "Draw with Apple Pencil or finger"
                        )
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(PocketTheme.textDim)
                        Text("Native PencilKit sheet · drawings stay in memory until you tap Done")
                            .font(.caption)
                            .foregroundStyle(PocketTheme.textDim.opacity(0.8))
                    }
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 24)
                    .allowsHitTesting(false)
                    .accessibilityIdentifier("nativeInk.emptyHint")
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .background(PocketTheme.background.ignoresSafeArea())
        .preferredColorScheme(.light)
    }

    private var toolbar: some View {
        HStack(spacing: 12) {
            Button("Cancel") {
                handleCancel(.user)
            }
            .font(.body)
            .foregroundStyle(PocketTheme.text)
            .disabled(isExporting)
            .accessibilityIdentifier("nativeInk.cancelButton")

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(request.title ?? "Native Ink")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PocketTheme.text)
                        .lineLimit(1)
                    Text("PencilKit")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(PocketTheme.accent)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(PocketTheme.accent.opacity(0.1), in: Capsule())
                }
                Text(metricsSubtitle)
                    .font(.caption2)
                    .foregroundStyle(PocketTheme.textDim)
                    .monospacedDigit()
                    .accessibilityIdentifier("nativeInk.metricsLabel")
            }

            Spacer(minLength: 8)

            HStack(spacing: 4) {
                toolbarIconButton(
                    systemName: "arrow.uturn.backward",
                    label: "Undo",
                    identifier: "nativeInk.undoButton",
                    disabled: !controller.canUndo || isExporting,
                    active: false,
                    action: { controller.undo() }
                )
                toolbarIconButton(
                    systemName: "arrow.uturn.forward",
                    label: "Redo",
                    identifier: "nativeInk.redoButton",
                    disabled: !controller.canRedo || isExporting,
                    active: false,
                    action: { controller.redo() }
                )
                toolbarIconButton(
                    systemName: "trash",
                    label: "Clear canvas",
                    identifier: "nativeInk.clearButton",
                    disabled: controller.isEmpty || isExporting,
                    active: false,
                    action: { controller.clear() }
                )
                toolbarIconButton(
                    systemName: guideStyle.symbolName,
                    label: guideStyle.label,
                    identifier: "nativeInk.guideButton",
                    disabled: isExporting,
                    active: guideStyle != .blank,
                    action: { guideStyle = guideStyle.next }
                )
                Button {
                    drawingPolicy = (drawingPolicy == .pencilOnly) ? .anyInput : .pencilOnly
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "applepencil")
                            .font(.system(size: 13, weight: .medium))
                        Text(drawingPolicy == .pencilOnly ? "Pencil only" : "Any input")
                            .font(.caption.weight(.medium))
                    }
                    .foregroundStyle(drawingPolicy == .pencilOnly ? PocketTheme.accent : PocketTheme.text)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(
                        drawingPolicy == .pencilOnly
                            ? PocketTheme.accent.opacity(0.12)
                            : PocketTheme.elevated,
                        in: Capsule()
                    )
                }
                .buttonStyle(.plain)
                .disabled(isExporting)
                .accessibilityLabel(
                    drawingPolicy == .pencilOnly
                        ? "Pencil only input enabled"
                        : "Finger and Pencil input enabled"
                )
                .accessibilityIdentifier("nativeInk.pencilOnlyToggle")
            }

            Button {
                handleDone()
            } label: {
                if isExporting {
                    ProgressView()
                        .tint(.white)
                        .frame(minWidth: 52, minHeight: 20)
                } else {
                    Text("Done")
                        .font(.subheadline.weight(.semibold))
                        .frame(minWidth: 52)
                }
            }
            .foregroundStyle(.white)
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(
                (controller.isEmpty || isExporting)
                    ? PocketTheme.accent.opacity(0.35)
                    : PocketTheme.accent,
                in: RoundedRectangle(cornerRadius: 8, style: .continuous)
            )
            .buttonStyle(.plain)
            .disabled(controller.isEmpty || isExporting)
            .accessibilityIdentifier("nativeInk.doneButton")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(PocketTheme.elevated)
    }

    private var metricsSubtitle: String {
        if controller.isEmpty {
            return "Experimental benchmark · 0 strokes"
        }
        let strokeWord = controller.strokeCount == 1 ? "stroke" : "strokes"
        let ptWord = controller.pointCount == 1 ? "pt" : "pts"
        return "\(controller.strokeCount) \(strokeWord) · \(controller.pointCount) \(ptWord)"
    }

    private func toolbarIconButton(
        systemName: String,
        label: String,
        identifier: String,
        disabled: Bool,
        active: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(
                    disabled
                        ? PocketTheme.textDim.opacity(0.45)
                        : (active ? PocketTheme.accent : PocketTheme.text)
                )
                .frame(width: 34, height: 32)
                .background(
                    active ? PocketTheme.accent.opacity(0.12) : Color.clear,
                    in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                )
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .accessibilityLabel(label)
        .accessibilityIdentifier(identifier)
    }

    private func handleCancel(_ reason: NativeInkCancelReason) {
        guard !didFinish else { return }
        didFinish = true
        controller.discardDrawing()
        onCancel(reason)
    }

    private func handleDone() {
        guard !didFinish, !isExporting else { return }
        isExporting = true
        let payload = controller.export(request: request, displayScale: displayScale)
        didFinish = true
        controller.discardDrawing()
        onDone(payload)
    }
}

/// Visual-only paper guide overlay (never included in exported PNGs).
private struct NativeInkGuideOverlay: View {
    let style: NativeInkGuideStyle
    private let spacing: CGFloat = 28

    var body: some View {
        Canvas { context, size in
            var path = Path()
            var y = spacing
            while y < size.height {
                path.move(to: CGPoint(x: 0, y: y))
                path.addLine(to: CGPoint(x: size.width, y: y))
                y += spacing
            }
            if style == .grid {
                var x = spacing
                while x < size.width {
                    path.move(to: CGPoint(x: x, y: 0))
                    path.addLine(to: CGPoint(x: x, y: size.height))
                    x += spacing
                }
            }
            context.stroke(path, with: .color(PocketTheme.border), lineWidth: 0.75)
        }
    }
}
#endif
#endif
