import Foundation
import PocketAgentWatchCore
import WatchConnectivity
#if canImport(WatchKit)
import WatchKit
#endif
#if canImport(WidgetKit)
import WidgetKit
#endif

/// Watch-side `WCSession` manager receiving counts-only summaries and minimal
/// pending-approval cards from the iPhone and proxying explicit wrist Approve/Deny
/// and voice-capture requests back to the iPhone.
///
/// The Watch NEVER communicates with a PocketAgent server directly and NEVER
/// holds session cookies, API tokens, or Keychain credentials.
@MainActor
final class WatchSessionManager: NSObject, ObservableObject {
    static let shared = WatchSessionManager()

    @Published private(set) var state = WatchCompanionState()
    @Published private(set) var isRefreshing = false
    @Published private(set) var isSendingVoiceNote = false

    private let complicationStore: WatchComplicationSnapshotStore
    private var isActivated = false

    override init() {
        self.complicationStore = WatchComplicationSnapshotStore.resolvedDefault()
        super.init()
    }

    func activate() {
        guard !isActivated else { return }
        isActivated = true
        guard WCSession.isSupported() else { return }
        let session = WCSession.default
        session.delegate = self
        session.activate()
    }

    func requestRefresh() {
        activate()
        guard WCSession.isSupported() else { return }
        let session = WCSession.default
        guard session.activationState == .activated else { return }

        // Always re-apply latest application context first so background updates appear immediately.
        if !session.receivedApplicationContext.isEmpty,
           let decoded = try? WatchMessageCodec.decode(from: session.receivedApplicationContext),
           case .summarySync(let contextSummary) = decoded {
            applyIncomingSummary(contextSummary)
        }

        guard session.isReachable else {
            state.isPhoneReachable = false
            return
        }

        guard let wireDict = try? WatchMessageCodec.encodeToDictionary(
            .requestSync(WatchSyncRequestPayload())
        ) else {
            return
        }

        isRefreshing = true
        session.sendMessage(
            wireDict,
            replyHandler: { reply in
                let decoded = try? WatchMessageCodec.decode(from: reply)
                Task { @MainActor in
                    WatchSessionManager.shared.isRefreshing = false
                    if case .summarySync(let fresh) = decoded {
                        WatchSessionManager.shared.applyIncomingSummary(fresh)
                    }
                }
            },
            errorHandler: { _ in
                Task { @MainActor in
                    WatchSessionManager.shared.isRefreshing = false
                }
            }
        )
    }

    /// Sends an explicit human Allow or Deny decision from `WatchApprovalDetailView`.
    /// Never auto-approves and never times out into Allow.
    func submitApprovalDecision(
        approvalID: String,
        decision: WatchApprovalDecision
    ) async -> WatchApprovalDecisionResponse {
        activate()
        let request = WatchApprovalDecisionRequest(
            approvalId: approvalID,
            decision: decision
        )
        guard WCSession.isSupported() else {
            return WatchApprovalDecisionResponse(
                approvalId: approvalID,
                nonce: request.nonce,
                status: .error,
                message: "WatchConnectivity unavailable."
            )
        }
        let session = WCSession.default
        guard session.activationState == .activated, session.isReachable else {
            state.isPhoneReachable = false
            return WatchApprovalDecisionResponse(
                approvalId: approvalID,
                nonce: request.nonce,
                status: .error,
                message: "iPhone not reachable."
            )
        }
        guard let wireDict = try? WatchMessageCodec.encodeToDictionary(.approvalDecisionRequest(request)) else {
            return WatchApprovalDecisionResponse(
                approvalId: approvalID,
                nonce: request.nonce,
                status: .error,
                message: "Could not encode request."
            )
        }

        state.markApprovalInFlight(approvalID)
        let response: WatchApprovalDecisionResponse = await withCheckedContinuation { continuation in
            session.sendMessage(
                wireDict,
                replyHandler: { reply in
                    if let decoded = try? WatchMessageCodec.decode(from: reply),
                       case .approvalDecisionResponse(let resp) = decoded {
                        continuation.resume(returning: resp)
                    } else {
                        continuation.resume(
                            returning: WatchApprovalDecisionResponse(
                                approvalId: approvalID,
                                nonce: request.nonce,
                                status: .error,
                                message: "Unexpected iPhone response."
                            )
                        )
                    }
                },
                errorHandler: { _ in
                    continuation.resume(
                        returning: WatchApprovalDecisionResponse(
                            approvalId: approvalID,
                            nonce: request.nonce,
                            status: .error,
                            message: "Could not reach iPhone."
                        )
                    )
                }
            )
        }

        state.applyApprovalResponse(response)
        persistComplicationSnapshot()
        playHaptic(success: response.status.isSuccess)
        return response
    }

    /// Sends a surrogate-safe, code-point-bounded voice note to the iPhone's
    /// `OfflineCaptureQueueStore` (Daily Note or Inbox).
    func sendVoiceCapture(
        rawText: String,
        destination: WatchCaptureDestination
    ) async -> WatchVoiceCaptureResponse {
        activate()
        guard let request = WatchVoiceCaptureRequest.sanitized(
            rawText: rawText,
            destination: destination
        ) else {
            return WatchVoiceCaptureResponse(
                nonce: WatchPrivacySanitizer.makeNonce(),
                status: .invalid,
                destination: destination,
                message: "Dictate a note first."
            )
        }

        guard WCSession.isSupported() else {
            return WatchVoiceCaptureResponse(
                nonce: request.nonce,
                status: .error,
                destination: destination,
                message: "WatchConnectivity unavailable."
            )
        }
        let session = WCSession.default
        guard session.activationState == .activated, session.isReachable else {
            state.isPhoneReachable = false
            return WatchVoiceCaptureResponse(
                nonce: request.nonce,
                status: .error,
                destination: destination,
                message: "Bring iPhone nearby to save."
            )
        }
        guard let wireDict = try? WatchMessageCodec.encodeToDictionary(.voiceCaptureRequest(request)) else {
            return WatchVoiceCaptureResponse(
                nonce: request.nonce,
                status: .error,
                destination: destination,
                message: "Could not encode note."
            )
        }

        isSendingVoiceNote = true
        defer { isSendingVoiceNote = false }

        let response: WatchVoiceCaptureResponse = await withCheckedContinuation { continuation in
            session.sendMessage(
                wireDict,
                replyHandler: { reply in
                    if let decoded = try? WatchMessageCodec.decode(from: reply),
                       case .voiceCaptureResponse(let resp) = decoded {
                        continuation.resume(returning: resp)
                    } else {
                        continuation.resume(
                            returning: WatchVoiceCaptureResponse(
                                nonce: request.nonce,
                                status: .error,
                                destination: destination,
                                message: "Unexpected iPhone response."
                            )
                        )
                    }
                },
                errorHandler: { _ in
                    continuation.resume(
                        returning: WatchVoiceCaptureResponse(
                            nonce: request.nonce,
                            status: .error,
                            destination: destination,
                            message: "Could not reach iPhone."
                        )
                    )
                }
            )
        }

        state.applyVoiceCaptureResponse(response)
        persistComplicationSnapshot()
        playHaptic(success: response.status.isSuccess)
        return response
    }

    // MARK: - Internal state application & complication sync

    fileprivate func applyIncomingSummary(_ summary: WatchSummaryPayload) {
        state.applySummary(summary)
        persistComplicationSnapshot()
    }

    fileprivate func updateReachability(_ reachable: Bool) {
        state.isPhoneReachable = reachable
    }

    private func persistComplicationSnapshot() {
        let snapshot = WatchComplicationMapper.fromSummary(state.summary)
        try? complicationStore.save(snapshot)
        #if canImport(WidgetKit)
        WidgetCenter.shared.reloadTimelines(ofKind: WatchCompanionLimits.watchComplicationKind)
        #endif
    }

    private func playHaptic(success: Bool) {
        #if canImport(WatchKit)
        WKInterfaceDevice.current().play(success ? .success : .failure)
        #endif
    }
}

extension WatchSessionManager: WCSessionDelegate {
    nonisolated func session(
        _ session: WCSession,
        activationDidCompleteWith activationState: WCSessionActivationState,
        error: Error?
    ) {
        let reachable = (activationState == .activated) && session.isReachable
        let contextDecoded: WatchWireMessage? = {
            guard activationState == .activated, !session.receivedApplicationContext.isEmpty else {
                return nil
            }
            return try? WatchMessageCodec.decode(from: session.receivedApplicationContext)
        }()
        Task { @MainActor in
            WatchSessionManager.shared.updateReachability(reachable)
            if case .summarySync(let summary) = contextDecoded {
                WatchSessionManager.shared.applyIncomingSummary(summary)
            }
            if reachable {
                WatchSessionManager.shared.requestRefresh()
            }
        }
    }

    nonisolated func sessionReachabilityDidChange(_ session: WCSession) {
        let reachable = session.isReachable
        Task { @MainActor in
            WatchSessionManager.shared.updateReachability(reachable)
            if reachable {
                WatchSessionManager.shared.requestRefresh()
            }
        }
    }

    nonisolated func session(
        _ session: WCSession,
        didReceiveApplicationContext applicationContext: [String: Any]
    ) {
        guard let decoded = try? WatchMessageCodec.decode(from: applicationContext) else { return }
        Task { @MainActor in
            if case .summarySync(let summary) = decoded {
                WatchSessionManager.shared.applyIncomingSummary(summary)
            }
        }
    }

    nonisolated func session(
        _ session: WCSession,
        didReceiveMessage message: [String: Any]
    ) {
        guard let decoded = try? WatchMessageCodec.decode(from: message) else { return }
        Task { @MainActor in
            switch decoded {
            case .summarySync(let summary):
                WatchSessionManager.shared.applyIncomingSummary(summary)
            case .approvalDecisionResponse(let resp):
                WatchSessionManager.shared.state.applyApprovalResponse(resp)
            case .voiceCaptureResponse(let resp):
                WatchSessionManager.shared.state.applyVoiceCaptureResponse(resp)
            case .requestSync, .approvalDecisionRequest, .voiceCaptureRequest:
                break
            }
        }
    }
}
