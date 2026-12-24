#if canImport(UIKit) && canImport(PencilKit)
import Combine
import Foundation
import PencilKit
import PocketAgentCore
import SwiftUI
import UIKit

/// Imperative handle bridging SwiftUI toolbar actions to the live `PKCanvasView`
/// without reassigning `canvasView.drawing` on SwiftUI re-renders (which would
/// stall Metal ink rendering and distort latency measurements).
@MainActor
final class NativeInkCanvasController: ObservableObject {
    @Published private(set) var strokeCount = 0
    @Published private(set) var pointCount = 0
    @Published private(set) var canUndo = false
    @Published private(set) var canRedo = false

    weak var canvasView: PKCanvasView?
    var toolPicker: PKToolPicker?

    var isEmpty: Bool { strokeCount == 0 }

    func refreshMetrics(from canvas: PKCanvasView) {
        let strokes = canvas.drawing.strokes
        let nextStrokeCount = strokes.count
        var nextPointCount = 0
        for stroke in strokes {
            nextPointCount += stroke.path.count
        }
        let nextCanUndo = canvas.undoManager?.canUndo ?? false
        let nextCanRedo = canvas.undoManager?.canRedo ?? false

        if strokeCount != nextStrokeCount { strokeCount = nextStrokeCount }
        if pointCount != nextPointCount { pointCount = nextPointCount }
        if canUndo != nextCanUndo { canUndo = nextCanUndo }
        if canRedo != nextCanRedo { canRedo = nextCanRedo }
    }

    func undo() {
        guard let canvasView else { return }
        canvasView.undoManager?.undo()
        refreshMetrics(from: canvasView)
    }

    func redo() {
        guard let canvasView else { return }
        canvasView.undoManager?.redo()
        refreshMetrics(from: canvasView)
    }

    func clear() {
        guard let canvasView else { return }
        let previous = canvasView.drawing
        guard !previous.strokes.isEmpty else { return }
        canvasView.undoManager?.registerUndo(withTarget: canvasView) { [weak self] target in
            target.drawing = previous
            Task { @MainActor [weak self] in
                self?.refreshMetrics(from: target)
            }
        }
        canvasView.drawing = PKDrawing()
        refreshMetrics(from: canvasView)
    }

    /// Drops the in-memory `PKDrawing` immediately on cancel or completion.
    func discardDrawing() {
        guard let canvasView else { return }
        canvasView.undoManager?.removeAllActions()
        canvasView.drawing = PKDrawing()
        toolPicker?.setVisible(false, forFirstResponder: canvasView)
        canvasView.resignFirstResponder()
        strokeCount = 0
        pointCount = 0
        canUndo = false
        canRedo = false
    }

    func export(request: NativeInkRequest, displayScale: CGFloat) -> NativeInkResultPayload {
        guard let canvasView else {
            return .cancelled(requestId: request.requestId, reason: .empty)
        }
        let scale = canvasView.window?.windowScene?.screen.scale ?? displayScale
        return NativeInkExporter.export(
            drawing: canvasView.drawing,
            canvasSize: canvasView.bounds.size,
            request: request,
            displayScale: scale
        )
    }
}

/// `PKCanvasView` subclass that activates `PKToolPicker` as soon as the modal
/// hosting controller attaches it to a window (including iPad Stage Manager).
@MainActor
final class PocketPKCanvasView: PKCanvasView {
    var onAttachedToWindow: (() -> Void)?

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window != nil {
            onAttachedToWindow?()
        }
    }
}

/// Wraps Metal-backed `PKCanvasView` + floating `PKToolPicker`.
///
/// Predicted touches, native palm rejection, Apple Pencil hover preview,
/// double-tap, and Apple Pencil Pro squeeze palette are handled natively by
/// `PKCanvasView` and `PKToolPicker` without overriding `UIPencilInteraction`.
struct NativeInkCanvasRepresentable: UIViewRepresentable {
    let controller: NativeInkCanvasController
    let drawingPolicy: NativeInkDrawingPolicy

    func makeCoordinator() -> Coordinator {
        Coordinator(controller: controller)
    }

    func makeUIView(context: Context) -> PocketPKCanvasView {
        let canvas = PocketPKCanvasView(frame: .zero)
        canvas.backgroundColor = .clear
        canvas.isOpaque = false
        canvas.overrideUserInterfaceStyle = .light
        canvas.isScrollEnabled = false
        canvas.alwaysBounceVertical = false
        canvas.alwaysBounceHorizontal = false
        canvas.bouncesZoom = false
        canvas.minimumZoomScale = 1.0
        canvas.maximumZoomScale = 1.0
        canvas.drawingPolicy = uiDrawingPolicy(drawingPolicy)
        canvas.delegate = context.coordinator
        canvas.accessibilityIdentifier = "nativeInk.canvas"
        canvas.accessibilityLabel = "Native PencilKit drawing canvas"

        let defaultInkColor = UIColor(
            red: 0x0B / 255.0,
            green: 0x0B / 255.0,
            blue: 0x0D / 255.0,
            alpha: 1.0
        )
        let defaultTool = PKInkingTool(.pen, color: defaultInkColor, width: 4.0)
        canvas.tool = defaultTool

        let picker = PKToolPicker()
        picker.selectedTool = defaultTool
        picker.addObserver(canvas)
        context.coordinator.toolPicker = picker
        controller.canvasView = canvas
        controller.toolPicker = picker

        canvas.onAttachedToWindow = { [weak canvas, weak picker] in
            Task { @MainActor in
                guard let canvas, let picker, canvas.window != nil else { return }
                picker.setVisible(true, forFirstResponder: canvas)
                if !canvas.isFirstResponder {
                    _ = canvas.becomeFirstResponder()
                }
            }
        }

        return canvas
    }

    func updateUIView(_ uiView: PocketPKCanvasView, context: Context) {
        let targetPolicy = uiDrawingPolicy(drawingPolicy)
        if uiView.drawingPolicy != targetPolicy {
            uiView.drawingPolicy = targetPolicy
        }
    }

    static func dismantleUIView(_ uiView: PocketPKCanvasView, coordinator: Coordinator) {
        uiView.onAttachedToWindow = nil
        uiView.delegate = nil
        if let picker = coordinator.toolPicker {
            picker.setVisible(false, forFirstResponder: uiView)
            picker.removeObserver(uiView)
        }
        uiView.resignFirstResponder()
        uiView.undoManager?.removeAllActions()
        uiView.drawing = PKDrawing()
        coordinator.toolPicker = nil
        if coordinator.controller.canvasView === uiView {
            coordinator.controller.canvasView = nil
            coordinator.controller.toolPicker = nil
        }
    }

    private func uiDrawingPolicy(_ policy: NativeInkDrawingPolicy) -> PKCanvasViewDrawingPolicy {
        switch policy {
        case .anyInput:
            return .anyInput
        case .pencilOnly:
            return .pencilOnly
        }
    }

    @MainActor
    final class Coordinator: NSObject, PKCanvasViewDelegate {
        let controller: NativeInkCanvasController
        var toolPicker: PKToolPicker?

        init(controller: NativeInkCanvasController) {
            self.controller = controller
            super.init()
        }

        func canvasViewDrawingDidChange(_ canvasView: PKCanvasView) {
            controller.refreshMetrics(from: canvasView)
        }
    }
}
#endif
