import Foundation

/// Shared terminal pinch-to-zoom bounds mirroring `apps/web/src/agent/terminal-font-pref.ts` (PA-350).
public enum TerminalFontZoomConstants {
    public static let minFontSizePt = 9
    public static let maxFontSizePt = 28
    /// Multiplicative scale factor per discrete 1 pt step (~8% pinch change per step).
    public static let scaleStepRatio: Double = 1.08
    public static let maxStepsPerGesture = maxFontSizePt - minFontSizePt
}

/// Payload dispatched on `window` as `CustomEvent('pocketagent:terminal-zoom')`.
public struct TerminalZoomEventPayload: Codable, Equatable, Hashable, Sendable {
    public let delta: Int

    public init(delta: Int) {
        self.delta = delta
    }
}

/// Quantizes continuous `UIPinchGestureRecognizer.scale` readings into discrete
/// `+/- 1 pt` increments with symmetric zoom-in/out hysteresis and clamping.
public struct TerminalPinchQuantizer: Equatable, Sendable {
    public let minFontSizePt: Int
    public let maxFontSizePt: Int
    public let scaleStepRatio: Double

    private var anchorScale: Double = 1.0
    private var trackedFontSizePt: Int?
    private var stepsEmittedInGesture: Int = 0
    private var isActive: Bool = false

    public init(
        minFontSizePt: Int = TerminalFontZoomConstants.minFontSizePt,
        maxFontSizePt: Int = TerminalFontZoomConstants.maxFontSizePt,
        scaleStepRatio: Double = TerminalFontZoomConstants.scaleStepRatio
    ) {
        self.minFontSizePt = min(minFontSizePt, maxFontSizePt)
        self.maxFontSizePt = max(minFontSizePt, maxFontSizePt)
        self.scaleStepRatio = max(1.01, scaleStepRatio)
    }

    public static func clampFontSize(
        _ size: Int,
        min minSize: Int = TerminalFontZoomConstants.minFontSizePt,
        max maxSize: Int = TerminalFontZoomConstants.maxFontSizePt
    ) -> Int {
        Swift.max(minSize, Swift.min(maxSize, size))
    }

    public func clamp(_ size: Int) -> Int {
        Self.clampFontSize(size, min: minFontSizePt, max: maxFontSizePt)
    }

    public func stepFontSize(current: Int, delta: Int) -> Int {
        clamp(current + delta)
    }

    public var currentTrackedFontSizePt: Int? {
        trackedFontSizePt
    }

    public mutating func begin(initialFontSizePt: Int? = nil) {
        anchorScale = 1.0
        stepsEmittedInGesture = 0
        isActive = true
        trackedFontSizePt = initialFontSizePt.map { clamp($0) }
    }

    /// Processes a new pinch `scale` value and returns an array of discrete
    /// `+1` or `-1` pt steps crossed since the last anchor.
    ///
    /// - Rejects non-finite or `<= 0` scale inputs safely.
    /// - Caps emitted steps per gesture at `maxFontSizePt - minFontSizePt`.
    /// - When `initialFontSizePt` was supplied to `begin(...)`, clamps steps at
    ///   `[minFontSizePt, maxFontSizePt]` so pinching past the bounds emits no
    ///   redundant events or haptics.
    public mutating func update(scale: Double) -> [Int] {
        guard isActive, scale.isFinite, scale > 0 else { return [] }
        let maxSteps = max(1, maxFontSizePt - minFontSizePt)
        var emitted: [Int] = []

        while stepsEmittedInGesture < maxSteps {
            let ratio = scale / anchorScale
            if ratio >= scaleStepRatio {
                anchorScale *= scaleStepRatio
                if let current = trackedFontSizePt {
                    if current >= maxFontSizePt {
                        anchorScale = scale
                        break
                    }
                    trackedFontSizePt = current + 1
                }
                emitted.append(1)
                stepsEmittedInGesture += 1
            } else if ratio <= (1.0 / scaleStepRatio) {
                anchorScale /= scaleStepRatio
                if let current = trackedFontSizePt {
                    if current <= minFontSizePt {
                        anchorScale = scale
                        break
                    }
                    trackedFontSizePt = current - 1
                }
                emitted.append(-1)
                stepsEmittedInGesture += 1
            } else {
                break
            }
        }
        return emitted
    }

    public mutating func end() {
        isActive = false
        anchorScale = 1.0
        stepsEmittedInGesture = 0
    }
}
