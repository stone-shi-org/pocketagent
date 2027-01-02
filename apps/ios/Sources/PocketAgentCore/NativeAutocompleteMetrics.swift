import Foundation

// MARK: - Native Autocomplete Impression Tracker & Batched Async Metrics Collector (PA-460 / PA-246)
//
// Invariants:
// - Zero network work per keystroke: flushes only on the 30s periodic timer or on
//   session/view teardown/background.
// - Sends nothing when there are no events to report.
// - Bounded in-memory queue (200 events) and conservative 60 KB serialized batch cap.
// - Fire-and-forget: failures drop the batch without ever affecting typing or sending.
// - Strictly refuses sending and wipes pending queues on App Lock, logout, server switch,
//   or server delete. Never logs prompt or suggestion text.

public enum NativeAutocompleteMetricsConstants {
    public static let shownDwellMs: Int64 = 300
    public static let typedThroughMinChars: Int = 3
    public static let flushIntervalSeconds: TimeInterval = 30.0
    public static let maxQueueSize: Int = 200
    public static let maxBatchEvents: Int = 200
    public static let maxSerializedBatchBytes: Int = 60 * 1024
    public static let maxClientTextChars: Int = 4_000
}

public enum NativeAutocompleteClientOutcome: String, Codable, Equatable, Hashable, Sendable {
    case shown
    case acceptedFull = "accepted_full"
    case acceptedPartial = "accepted_partial"
    case dismissed
    case typedThrough = "typed_through"
    case diverged
}

public struct NativeAutocompleteMetricEventInput: Encodable, Equatable, Sendable {
    public let ts: Int64
    public let requestId: String?
    public let surface: String
    public let source: NativeAutocompleteSource
    public let modelId: String?
    public let wireMode: NativePromptCompletionWireMode?
    public let device: NativeAutocompleteDevice
    public let contextLevel: NativeAutocompleteContextLevel
    public let outcome: NativeAutocompleteClientOutcome
    public let suggestionChars: Int
    public let suggestionWords: Int
    public let typedPrefixChars: Int
    public let visibleMs: Int?
    public let acceptAfterMs: Int?
    public let acceptedChars: Int
    public let typedThroughChars: Int
    public let latencyMs: Int?
    public let alreadyCountedShown: Bool?
    public let typedText: String?
    public let suggestionText: String?

    public init(
        ts: Int64,
        requestId: String? = nil,
        surface: String = "prompt",
        source: NativeAutocompleteSource,
        modelId: String? = nil,
        wireMode: NativePromptCompletionWireMode? = nil,
        device: NativeAutocompleteDevice,
        contextLevel: NativeAutocompleteContextLevel = .basic,
        outcome: NativeAutocompleteClientOutcome,
        suggestionChars: Int = 0,
        suggestionWords: Int = 0,
        typedPrefixChars: Int = 0,
        visibleMs: Int? = nil,
        acceptAfterMs: Int? = nil,
        acceptedChars: Int = 0,
        typedThroughChars: Int = 0,
        latencyMs: Int? = nil,
        alreadyCountedShown: Bool? = nil,
        typedText: String? = nil,
        suggestionText: String? = nil
    ) {
        self.ts = ts
        self.requestId = requestId
        self.surface = surface
        self.source = source
        self.modelId = modelId
        self.wireMode = wireMode
        self.device = device
        self.contextLevel = contextLevel
        self.outcome = outcome
        self.suggestionChars = max(0, suggestionChars)
        self.suggestionWords = max(0, suggestionWords)
        self.typedPrefixChars = max(0, typedPrefixChars)
        self.visibleMs = visibleMs.map { max(0, $0) }
        self.acceptAfterMs = acceptAfterMs.map { max(0, $0) }
        self.acceptedChars = max(0, acceptedChars)
        self.typedThroughChars = max(0, typedThroughChars)
        self.latencyMs = latencyMs.map { max(0, $0) }
        self.alreadyCountedShown = alreadyCountedShown
        self.typedText = typedText
        self.suggestionText = suggestionText
    }

    public func strippingOptionalText() -> NativeAutocompleteMetricEventInput {
        NativeAutocompleteMetricEventInput(
            ts: ts,
            requestId: requestId,
            surface: surface,
            source: source,
            modelId: modelId,
            wireMode: wireMode,
            device: device,
            contextLevel: contextLevel,
            outcome: outcome,
            suggestionChars: suggestionChars,
            suggestionWords: suggestionWords,
            typedPrefixChars: typedPrefixChars,
            visibleMs: visibleMs,
            acceptAfterMs: acceptAfterMs,
            acceptedChars: acceptedChars,
            typedThroughChars: typedThroughChars,
            latencyMs: latencyMs,
            alreadyCountedShown: alreadyCountedShown,
            typedText: nil,
            suggestionText: nil
        )
    }
}

public struct NativeAutocompleteMetricsBatchPayload: Encodable, Equatable, Sendable {
    public let events: [NativeAutocompleteMetricEventInput]

    public init(events: [NativeAutocompleteMetricEventInput]) {
        self.events = events
    }
}

/// Per-composer state machine tracking a single active ghost impression and emitting
/// canonical events into a sink (matching `AutocompleteImpressionTracker` in web).
public final class NativeAutocompleteImpressionTracker {
    private struct ActiveImpression {
        let source: NativeAutocompleteSource
        let modelID: String?
        let wireMode: NativePromptCompletionWireMode?
        let requestID: String?
        let latencyMs: Int?
        var device: NativeAutocompleteDevice
        let contextLevel: NativeAutocompleteContextLevel
        let fullText: String
        let startText: String
        let initialRemainder: String
        var lastText: String
        var typedThroughChars: Int
        let shownAtMs: Int64
        var shownReported: Bool
    }

    private var active: ActiveImpression?
    private let surface: String
    private let nowMs: () -> Int64
    private let getIncludeText: () -> Bool
    private let enqueueEvent: (NativeAutocompleteMetricEventInput) -> Void

    public init(
        surface: String = "prompt",
        nowMs: @escaping () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) },
        getIncludeText: @escaping () -> Bool = { false },
        enqueueEvent: @escaping (NativeAutocompleteMetricEventInput) -> Void
    ) {
        self.surface = surface
        self.nowMs = nowMs
        self.getIncludeText = getIncludeText
        self.enqueueEvent = enqueueEvent
    }

    public func observe(
        text: String,
        completion: NativeInlineCompletion?,
        device: NativeAutocompleteDevice,
        contextLevel: NativeAutocompleteContextLevel? = nil,
        includeText: Bool? = nil
    ) {
        let now = nowMs()
        let shouldInclude = includeText ?? getIncludeText()

        guard var current = active else {
            if let completion, !completion.remainder.isEmpty {
                active = createActive(
                    text: text,
                    completion: completion,
                    device: device,
                    contextLevel: contextLevel,
                    now: now
                )
            }
            return
        }

        if let completion, !completion.remainder.isEmpty, isSameSuggestion(current, completion) {
            if text.count > current.lastText.count,
               current.fullText.lowercased().hasPrefix(text.lowercased()) {
                let matched = max(0, text.count - current.startText.count)
                current.typedThroughChars = min(
                    current.initialRemainder.count,
                    max(current.typedThroughChars, matched)
                )
            }
            current.lastText = text
            current.device = device
            active = current
            return
        }

        finalizeOnTransition(&current, nextText: text, now: now, includeText: shouldInclude)
        if let completion, !completion.remainder.isEmpty {
            active = createActive(
                text: text,
                completion: completion,
                device: device,
                contextLevel: contextLevel,
                now: now
            )
        } else {
            active = nil
        }
    }

    public func recordAccept(
        completion: NativeInlineCompletion,
        text: String,
        acceptedChunk: String,
        partial: Bool,
        device: NativeAutocompleteDevice,
        contextLevel: NativeAutocompleteContextLevel? = nil,
        includeText: Bool? = nil
    ) {
        let now = nowMs()
        let shouldInclude = includeText ?? getIncludeText()

        var matchActive: ActiveImpression?
        if var current = active {
            if isSameSuggestion(current, completion) {
                matchActive = current
            } else {
                finalizeOnTransition(&current, nextText: text, now: now, includeText: shouldInclude)
            }
        }

        let shownAt = matchActive?.shownAtMs ?? now
        let visibleMs = max(0, Int(now - shownAt))
        let startText = matchActive?.startText ?? text
        let initialRemainder = matchActive?.initialRemainder ?? completion.remainder
        let isModel = completion.source == .model
        let effectiveContext: NativeAutocompleteContextLevel = isModel
            ? (contextLevel ?? completion.contextLevel ?? matchActive?.contextLevel ?? .basic)
            : .basic

        enqueueEvent(NativeAutocompleteMetricEventInput(
            ts: now,
            requestId: isModel ? (completion.requestID ?? matchActive?.requestID) : nil,
            surface: surface,
            source: completion.source,
            modelId: isModel ? (completion.modelID ?? matchActive?.modelID) : nil,
            wireMode: isModel ? (completion.wireMode ?? matchActive?.wireMode) : nil,
            device: device,
            contextLevel: effectiveContext,
            outcome: partial ? .acceptedPartial : .acceptedFull,
            suggestionChars: initialRemainder.count,
            suggestionWords: countWords(initialRemainder),
            typedPrefixChars: startText.count,
            visibleMs: visibleMs,
            acceptAfterMs: visibleMs,
            acceptedChars: acceptedChunk.count,
            typedThroughChars: 0,
            latencyMs: isModel ? (completion.latencyMs ?? matchActive?.latencyMs) : nil,
            alreadyCountedShown: matchActive?.shownReported == true ? true : nil,
            typedText: shouldInclude ? clampText(startText) : nil,
            suggestionText: shouldInclude ? clampText(initialRemainder) : nil
        ))

        active = nil
    }

    public func recordDismiss(
        completion: NativeInlineCompletion,
        text: String,
        device: NativeAutocompleteDevice,
        contextLevel: NativeAutocompleteContextLevel? = nil,
        includeText: Bool? = nil
    ) {
        let now = nowMs()
        let shouldInclude = includeText ?? getIncludeText()

        var matchActive: ActiveImpression?
        if var current = active {
            if isSameSuggestion(current, completion) {
                matchActive = current
            } else {
                finalizeOnTransition(&current, nextText: text, now: now, includeText: shouldInclude)
            }
        }

        let shownAt = matchActive?.shownAtMs ?? now
        let visibleMs = max(0, Int(now - shownAt))
        let startText = matchActive?.startText ?? text
        let initialRemainder = matchActive?.initialRemainder ?? completion.remainder
        let isModel = completion.source == .model
        let effectiveContext: NativeAutocompleteContextLevel = isModel
            ? (contextLevel ?? completion.contextLevel ?? matchActive?.contextLevel ?? .basic)
            : .basic

        enqueueEvent(NativeAutocompleteMetricEventInput(
            ts: now,
            requestId: isModel ? (completion.requestID ?? matchActive?.requestID) : nil,
            surface: surface,
            source: completion.source,
            modelId: isModel ? (completion.modelID ?? matchActive?.modelID) : nil,
            wireMode: isModel ? (completion.wireMode ?? matchActive?.wireMode) : nil,
            device: device,
            contextLevel: effectiveContext,
            outcome: .dismissed,
            suggestionChars: initialRemainder.count,
            suggestionWords: countWords(initialRemainder),
            typedPrefixChars: startText.count,
            visibleMs: visibleMs,
            acceptAfterMs: nil,
            acceptedChars: 0,
            typedThroughChars: 0,
            latencyMs: isModel ? (completion.latencyMs ?? matchActive?.latencyMs) : nil,
            alreadyCountedShown: matchActive?.shownReported == true ? true : nil,
            typedText: shouldInclude ? clampText(startText) : nil,
            suggestionText: shouldInclude ? clampText(initialRemainder) : nil
        ))

        active = nil
    }

    public func recordSend(sentText: String, includeText: Bool? = nil) {
        guard var current = active else { return }
        let now = nowMs()
        finalizeOnTransition(&current, nextText: sentText, now: now, includeText: includeText ?? getIncludeText())
        active = nil
    }

    public func snapshotIfShown() {
        guard var current = active, !current.shownReported else { return }
        let now = nowMs()
        let visibleMs = max(0, Int(now - current.shownAtMs))
        guard Int64(visibleMs) >= NativeAutocompleteMetricsConstants.shownDwellMs else { return }

        current.shownReported = true
        active = current

        let shouldInclude = getIncludeText()
        let isModel = current.source == .model
        enqueueEvent(NativeAutocompleteMetricEventInput(
            ts: now,
            requestId: isModel ? current.requestID : nil,
            surface: surface,
            source: current.source,
            modelId: isModel ? current.modelID : nil,
            wireMode: isModel ? current.wireMode : nil,
            device: current.device,
            contextLevel: isModel ? current.contextLevel : .basic,
            outcome: .shown,
            suggestionChars: current.initialRemainder.count,
            suggestionWords: countWords(current.initialRemainder),
            typedPrefixChars: current.startText.count,
            visibleMs: visibleMs,
            acceptAfterMs: nil,
            acceptedChars: 0,
            typedThroughChars: 0,
            latencyMs: isModel ? current.latencyMs : nil,
            alreadyCountedShown: nil,
            typedText: shouldInclude ? clampText(current.startText) : nil,
            suggestionText: shouldInclude ? clampText(current.initialRemainder) : nil
        ))
    }

    /// Resets active state without emitting any event (used on App Lock / logout / wipe).
    public func clearWithoutReporting() {
        active = nil
    }

    public func reset() {
        snapshotIfShown()
        active = nil
    }

    private func createActive(
        text: String,
        completion: NativeInlineCompletion,
        device: NativeAutocompleteDevice,
        contextLevel: NativeAutocompleteContextLevel?,
        now: Int64
    ) -> ActiveImpression {
        let isModel = completion.source == .model
        return ActiveImpression(
            source: completion.source,
            modelID: isModel ? completion.modelID : nil,
            wireMode: isModel ? completion.wireMode : nil,
            requestID: isModel ? completion.requestID : nil,
            latencyMs: isModel ? completion.latencyMs : nil,
            device: device,
            contextLevel: isModel ? (contextLevel ?? completion.contextLevel ?? .basic) : .basic,
            fullText: completion.fullText,
            startText: text,
            initialRemainder: completion.remainder,
            lastText: text,
            typedThroughChars: 0,
            shownAtMs: now,
            shownReported: false
        )
    }

    private func isSameSuggestion(_ active: ActiveImpression, _ completion: NativeInlineCompletion) -> Bool {
        guard active.source == completion.source else { return false }
        if let aReq = active.requestID, let bReq = completion.requestID, aReq != bReq {
            return false
        }
        return active.fullText.lowercased() == completion.fullText.lowercased()
    }

    private func finalizeOnTransition(
        _ active: inout ActiveImpression,
        nextText: String,
        now: Int64,
        includeText: Bool
    ) {
        let visibleMs = max(0, Int(now - active.shownAtMs))
        let lowerFull = active.fullText.lowercased()
        let lowerNext = nextText.lowercased()

        let fullyMatched = !active.initialRemainder.isEmpty
            && nextText.count >= active.fullText.count
            && lowerNext.hasPrefix(lowerFull)
        if fullyMatched {
            active.typedThroughChars = active.initialRemainder.count
        } else if nextText.count > active.lastText.count && lowerFull.hasPrefix(lowerNext) {
            let matched = max(0, nextText.count - active.startText.count)
            active.typedThroughChars = min(
                active.initialRemainder.count,
                max(active.typedThroughChars, matched)
            )
        }

        let isTypedThrough = fullyMatched
            || active.typedThroughChars >= NativeAutocompleteMetricsConstants.typedThroughMinChars
        if !isTypedThrough
            && Int64(visibleMs) < NativeAutocompleteMetricsConstants.shownDwellMs
            && !active.shownReported {
            return
        }

        let isModel = active.source == .model
        enqueueEvent(NativeAutocompleteMetricEventInput(
            ts: now,
            requestId: isModel ? active.requestID : nil,
            surface: surface,
            source: active.source,
            modelId: isModel ? active.modelID : nil,
            wireMode: isModel ? active.wireMode : nil,
            device: active.device,
            contextLevel: isModel ? active.contextLevel : .basic,
            outcome: isTypedThrough ? .typedThrough : .diverged,
            suggestionChars: active.initialRemainder.count,
            suggestionWords: countWords(active.initialRemainder),
            typedPrefixChars: active.startText.count,
            visibleMs: visibleMs,
            acceptAfterMs: nil,
            acceptedChars: 0,
            typedThroughChars: isTypedThrough ? active.typedThroughChars : 0,
            latencyMs: isModel ? active.latencyMs : nil,
            alreadyCountedShown: active.shownReported ? true : nil,
            typedText: includeText ? clampText(active.startText) : nil,
            suggestionText: includeText ? clampText(active.initialRemainder) : nil
        ))
    }

    private func countWords(_ text: String) -> Int {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return 0 }
        return trimmed.split(whereSeparator: { $0.isWhitespace }).count
    }

    private func clampText(_ text: String) -> String {
        text.count <= NativeAutocompleteMetricsConstants.maxClientTextChars
            ? text
            : String(text.prefix(NativeAutocompleteMetricsConstants.maxClientTextChars))
    }
}

/// Bounded in-memory async batched metrics collector for one `(profileID, hostID)`.
@MainActor
public final class NativeAutocompleteMetricsCollector {
    public typealias Sender = @Sendable ([NativeAutocompleteMetricEventInput]) async throws -> Void

    private var queue: [NativeAutocompleteMetricEventInput] = []
    private var sender: Sender
    private let maxQueueSize: Int
    private let maxBatchEvents: Int
    private let maxBatchBytes: Int
    private let flushIntervalSeconds: TimeInterval
    private let isLockedProvider: () -> Bool
    private var periodicTask: Task<Void, Never>?
    private var disposed = false

    public var pendingCount: Int { queue.count }

    public init(
        flushIntervalSeconds: TimeInterval = NativeAutocompleteMetricsConstants.flushIntervalSeconds,
        maxQueueSize: Int = NativeAutocompleteMetricsConstants.maxQueueSize,
        maxBatchEvents: Int = NativeAutocompleteMetricsConstants.maxBatchEvents,
        maxBatchBytes: Int = NativeAutocompleteMetricsConstants.maxSerializedBatchBytes,
        isLockedProvider: @escaping () -> Bool = { false },
        send: @escaping Sender
    ) {
        self.flushIntervalSeconds = flushIntervalSeconds
        self.maxQueueSize = maxQueueSize
        self.maxBatchEvents = min(maxBatchEvents, NativeAutocompleteMetricsConstants.maxBatchEvents)
        self.maxBatchBytes = maxBatchBytes
        self.isLockedProvider = isLockedProvider
        self.sender = send
    }

    public func updateSender(_ send: @escaping Sender) {
        self.sender = send
    }

    public func enqueue(_ event: NativeAutocompleteMetricEventInput) {
        guard !disposed, !isLockedProvider() else { return }
        queue.append(event)
        if queue.count > maxQueueSize {
            queue.removeFirst(queue.count - maxQueueSize)
        }
        ensurePeriodicTimer()
    }

    @discardableResult
    public func flush(drainAll: Bool = false) async -> Bool {
        guard !disposed,
              !isLockedProvider(),
              AppLockPolicy.allowsPromptAutocompleteNetworkActivity(isLocked: isLockedProvider()) else {
            return false
        }
        guard !queue.isEmpty else { return false }

        var sentAny = false
        repeat {
            let batch = takeBoundedBatch()
            guard !batch.isEmpty else { break }
            sentAny = true
            do {
                try await sender(batch)
            } catch {
                // Fire-and-forget: drop failed batch so typing/UI is never affected.
                return false
            }
            if isLockedProvider() || disposed {
                return sentAny
            }
        } while drainAll && !queue.isEmpty

        return sentAny
    }

    public func clear() {
        queue.removeAll()
        periodicTask?.cancel()
        periodicTask = nil
    }

    public func dispose() {
        disposed = true
        clear()
    }

    private func ensurePeriodicTimer() {
        guard periodicTask == nil, !disposed, flushIntervalSeconds > 0 else { return }
        let intervalNanos = UInt64(max(0.05, flushIntervalSeconds) * 1_000_000_000)
        periodicTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: intervalNanos)
                guard !Task.isCancelled, let self else { break }
                if self.queue.isEmpty {
                    self.periodicTask = nil
                    break
                }
                _ = await self.flush()
            }
        }
    }

    private func takeBoundedBatch() -> [NativeAutocompleteMetricEventInput] {
        var batch: [NativeAutocompleteMetricEventInput] = []
        let encoder = JSONEncoder()
        var bytes = 16 // `{"events":[]}` framing overhead

        while !queue.isEmpty && batch.count < maxBatchEvents {
            let next = queue[0]
            let encodedSize = (try? encoder.encode(next).count) ?? 256
            let itemBytes = encodedSize + (batch.isEmpty ? 0 : 1)

            if bytes + itemBytes > maxBatchBytes {
                if !batch.isEmpty { break }
                let stripped = next.strippingOptionalText()
                queue.removeFirst()
                let strippedSize = (try? encoder.encode(stripped).count) ?? 256
                if strippedSize + 16 <= maxBatchBytes {
                    batch.append(stripped)
                }
                break
            }

            queue.removeFirst()
            batch.append(next)
            bytes += itemBytes
        }
        return batch
    }
}
