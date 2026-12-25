#if canImport(UIKit)
import Foundation
import PocketAgentCore
import UIKit
#if PAID_RELEASE && canImport(WatchConnectivity)
import WatchConnectivity
#endif

#if PAID_RELEASE && canImport(WatchConnectivity)

private struct CompositeWatchSessionCookieProvider: SessionCookieProvider, Sendable {
    private let webKit = WebKitSessionCookieProvider()
    private let keychain = SharedSessionKeychain.shared

    func cookieHeader(for url: URL) async -> String? {
        if let webHeader = await webKit.cookieHeader(for: url),
           !webHeader.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return webHeader
        }
        return await keychain.cookieHeader(for: url)
    }
}

/// Fail-closed App Lock checker combining live in-process `AppLockRuntimeTracker`
/// and shared App Group `SharedAppLockStateChecker`.
private struct CompositeWatchAppLockChecker: HeadlessAppLockChecker, Sendable {
    private let sharedChecker: SharedAppLockStateChecker

    init(paths: AppGroupPaths) {
        self.sharedChecker = SharedAppLockStateChecker(paths: paths)
    }

    func isLockedForHeadlessExecution() -> Bool {
        AppLockRuntimeTracker.shared.isLockedForHeadlessExecution()
            || sharedChecker.isLockedForHeadlessExecution()
    }
}

private struct LiveWatchServerIdentityProvider: WatchServerIdentityProvider, Sendable {
    func currentServerIdentity() async -> WatchServerIdentitySnapshot {
        await MainActor.run {
            let profiles = ServerStore().profiles
            let serverIDs = RemotePushManager.shared.knownServerIDsByURL
            let pendingUnregisters = RemotePushManager.shared.pendingUnregisterServerURLs
            return WatchServerIdentitySnapshot(
                profiles: profiles,
                serverIDsByURL: serverIDs,
                pendingUnregisterURLs: pendingUnregisters
            )
        }
    }
}

private final class UncheckedWatchReplyHandler: @unchecked Sendable {
    private let handler: ([String: Any]) -> Void

    init(_ handler: @escaping ([String: Any]) -> Void) {
        self.handler = handler
    }

    func reply(_ payload: [String: Any]) {
        handler(payload)
    }
}

/// iPhone-side `WatchConnectivity` (`WCSession`) bridge strictly compiled for `PaidRelease`.
///
/// Relays ONLY non-sensitive data (counts-only summary, reachability, opaque server label,
/// and minimal pending-approval cards) to the paired Apple Watch and proxies explicit
/// wrist Approve/Deny and voice-capture requests through `WatchPhoneCoordinator`.
///
/// Never sends terminal logs, chat transcripts, raw shell commands, file bodies,
/// session cookies, tokens, or Keychain secrets to the watch.
@MainActor
public final class WatchConnectivityBridge: NSObject {
    public static let shared = WatchConnectivityBridge()

    private let coordinator: WatchPhoneCoordinator
    private let container: ResolvedAppGroupContainer
    private let lockChecker: CompositeWatchAppLockChecker
    private var isActivated = false

    public override init() {
        let resolvedContainer = AppGroupContainerResolver.resolve()
        let checker = CompositeWatchAppLockChecker(paths: resolvedContainer.paths)
        self.container = resolvedContainer
        self.lockChecker = checker
        self.coordinator = WatchPhoneCoordinator(
            transport: URLSessionHeadlessTransport(),
            cookieProvider: CompositeWatchSessionCookieProvider(),
            lockChecker: checker,
            queueStore: SharedContainerCoordinator.shared.queueStore,
            hintsStore: SharedContainerCoordinator.shared.hintsStore,
            serverIdentityProvider: LiveWatchServerIdentityProvider()
        )
        super.init()
    }

    public func activate() {
        guard !isActivated else { return }
        isActivated = true
        guard WCSession.isSupported() else { return }
        let session = WCSession.default
        session.delegate = self
        session.activate()
    }

    public func syncInitialState(activeProfile: ServerProfile?, isLocked: Bool) {
        activate()
        Task { @MainActor in
            let summary = await coordinator.handleAppLockChanged(
                isLocked: isLocked,
                activeProfile: activeProfile
            )
            pushSummaryToWatch(summary)
            if !isLocked, let activeProfile {
                handleRefreshOutcome(await coordinator.refreshFromServerOutcome(profile: activeProfile))
            }
        }
    }

    public func handleAppLockChanged(isLocked: Bool, activeProfile: ServerProfile?) {
        Task { @MainActor in
            let summary = await coordinator.handleAppLockChanged(
                isLocked: isLocked,
                activeProfile: activeProfile
            )
            pushSummaryToWatch(summary)
            if !isLocked, let activeProfile {
                handleRefreshOutcome(await coordinator.refreshFromServerOutcome(profile: activeProfile))
            }
        }
    }

    public func handleAuthenticatedChanged(
        _ authenticated: Bool,
        for profile: ServerProfile?,
        isLocked: Bool
    ) {
        Task { @MainActor in
            if isLocked {
                let locked = await coordinator.handleAppLockChanged(
                    isLocked: true,
                    activeProfile: profile
                )
                pushSummaryToWatch(locked)
                return
            }
            let summary = await coordinator.handleAuthenticatedChanged(
                authenticated,
                profile: profile
            )
            pushSummaryToWatch(summary)
            if authenticated, let profile {
                handleRefreshOutcome(await coordinator.refreshFromServerOutcome(profile: profile))
            }
        }
    }

    public func handleServerSwitched(to profile: ServerProfile?, isLocked: Bool) {
        Task { @MainActor in
            let summary = await coordinator.handleServerSwitched(to: profile)
            pushSummaryToWatch(isLocked ? .locked() : summary)
            if !isLocked, let profile {
                handleRefreshOutcome(await coordinator.refreshFromServerOutcome(profile: profile))
            }
        }
    }

    public func handleServerDeleted(
        _ deletedProfile: ServerProfile,
        remainingActiveProfile: ServerProfile?
    ) {
        Task { @MainActor in
            let summary = await coordinator.handleServerDeleted(
                deletedProfile,
                remainingActiveProfile: remainingActiveProfile
            )
            pushSummaryToWatch(summary)
        }
    }

    public func handleSummarySnapshotUpdated(
        _ snapshot: WidgetSummarySnapshot,
        profile: ServerProfile?,
        isLocked: Bool
    ) {
        Task { @MainActor in
            if isLocked {
                let locked = await coordinator.handleAppLockChanged(
                    isLocked: true,
                    activeProfile: profile
                )
                pushSummaryToWatch(locked)
                return
            }
            let summary = await coordinator.applyWidgetSummarySnapshot(snapshot, profile: profile)
            pushSummaryToWatch(summary)
            if !summary.reachability.isRestricted,
               let profile,
               snapshot.pendingApprovals > summary.pendingApprovals.count {
                handleRefreshOutcome(await coordinator.refreshFromServerOutcome(profile: profile))
            }
        }
    }

    public func handleApprovalBannerShown(
        _ banner: ApprovalBannerPayload,
        for profile: ServerProfile?,
        isLocked: Bool
    ) {
        guard !isLocked, let profile else { return }
        let serverID = RemotePushManager.shared.knownServerIDsByURL[profile.urlString]
        Task { @MainActor in
            let summary = await coordinator.upsertBridgeApproval(
                banner,
                profile: profile,
                serverID: serverID
            )
            pushSummaryToWatch(summary)
        }
    }

    public func handleApprovalBannerDismissed(approvalID: String, isLocked: Bool) {
        Task { @MainActor in
            let summary = await coordinator.dismissBridgeApproval(approvalID: approvalID)
            pushSummaryToWatch(isLocked ? .locked() : summary)
        }
    }

    // MARK: - Outbound delivery & defer-or-resync

    private func handleRefreshOutcome(_ outcome: WatchRefreshResult) {
        switch outcome {
        case .refreshed(let summary):
            pushSummaryToWatch(summary)
        case .abandoned(let currentSummary):
            // Ensure a newly detected fail-closed lock still pushes `.locked` to Watch,
            // while never overwriting an already-pushed logout/switch/delete summary.
            if currentSummary.reachability == .locked {
                pushSummaryToWatch(currentSummary)
            }
        }
    }

    private func resyncLatestSummaryIfReady() {
        Task { @MainActor in
            let summary = await coordinator.summaryForResync()
            pushSummaryToWatch(summary)
        }
    }

    private func pushSummaryToWatch(_ summary: WatchSummaryPayload) {
        // Fail-closed re-check immediately before publishing anything over WatchConnectivity.
        let safeSummary = lockChecker.isLockedForHeadlessExecution() ? .locked() : summary
        guard WCSession.isSupported() else { return }
        let session = WCSession.default
        guard session.activationState == .activated,
              session.isPaired,
              session.isWatchAppInstalled else {
            // Retain in `coordinator.latestSummary` until watch session activates or pairs.
            return
        }
        guard let wireDict = try? WatchMessageCodec.encodeToDictionary(.summarySync(safeSummary)) else {
            return
        }
        do {
            try session.updateApplicationContext(wireDict)
            Task { await coordinator.markSummaryPushed() }
        } catch {
            // Keep pending in memory so next reachability / activation retries cleanly.
        }
        if session.isReachable {
            session.sendMessage(wireDict, replyHandler: nil, errorHandler: nil)
        }
    }

    private func handleIncomingMessage(
        _ message: WatchWireMessage,
        replyBox: UncheckedWatchReplyHandler?
    ) async {
        // Ensure the active profile is known even on a cold background Watch wake.
        let fallbackProfile = ServerStore().activeProfile
            ?? SharedContainerCoordinator.shared.serverSnapshotStore.load()?.activeProfile

        switch message {
        case .requestSync:
            let outcome = await coordinator.refreshFromServerOutcome(profile: fallbackProfile)
            if case .refreshed(let fresh) = outcome {
                pushSummaryToWatch(fresh)
            }
            let replySummary = lockChecker.isLockedForHeadlessExecution() ? .locked() : outcome.summary
            if let replyBox,
               let dict = try? WatchMessageCodec.encodeToDictionary(.summarySync(replySummary)) {
                replyBox.reply(dict)
            }

        case .approvalDecisionRequest(let request):
            let (response, updatedSummary) = await coordinator.handleApprovalDecision(
                request,
                fallbackProfile: fallbackProfile
            )
            pushSummaryToWatch(updatedSummary)
            if let replyBox,
               let dict = try? WatchMessageCodec.encodeToDictionary(.approvalDecisionResponse(response)) {
                replyBox.reply(dict)
            }
            if response.status.isSuccess,
               !lockChecker.isLockedForHeadlessExecution(),
               let profile = fallbackProfile {
                await SharedContainerCoordinator.shared.refreshWidgetSummary(
                    for: profile,
                    isLocked: false
                )
            }

        case .voiceCaptureRequest(let request):
            let response = await coordinator.handleVoiceCapture(
                request,
                fallbackProfile: fallbackProfile
            )
            if let replyBox,
               let dict = try? WatchMessageCodec.encodeToDictionary(.voiceCaptureResponse(response)) {
                replyBox.reply(dict)
            }
            if response.status == .queued, let profile = fallbackProfile {
                SharedContainerCoordinator.shared.refreshPendingCounts()
                Task { @MainActor in
                    await SharedContainerCoordinator.shared.flushCaptureQueue(for: profile)
                }
            }

        case .summarySync, .approvalDecisionResponse, .voiceCaptureResponse:
            // iPhone does not accept downstream-only messages from Watch.
            break
        }
    }
}

extension WatchConnectivityBridge: WCSessionDelegate {
    public nonisolated func session(
        _ session: WCSession,
        activationDidCompleteWith activationState: WCSessionActivationState,
        error: Error?
    ) {
        guard activationState == .activated else { return }
        Task { @MainActor in
            WatchConnectivityBridge.shared.resyncLatestSummaryIfReady()
        }
    }

    public nonisolated func sessionDidBecomeInactive(_ session: WCSession) {}

    public nonisolated func sessionDidDeactivate(_ session: WCSession) {
        session.activate()
    }

    public nonisolated func sessionWatchStateDidChange(_ session: WCSession) {
        Task { @MainActor in
            WatchConnectivityBridge.shared.resyncLatestSummaryIfReady()
        }
    }

    public nonisolated func sessionReachabilityDidChange(_ session: WCSession) {
        guard session.isReachable else { return }
        Task { @MainActor in
            WatchConnectivityBridge.shared.resyncLatestSummaryIfReady()
        }
    }

    public nonisolated func session(
        _ session: WCSession,
        didReceiveMessage message: [String: Any]
    ) {
        guard let decoded = try? WatchMessageCodec.decode(from: message) else { return }
        Task { @MainActor in
            await WatchConnectivityBridge.shared.handleIncomingMessage(decoded, replyBox: nil)
        }
    }

    public nonisolated func session(
        _ session: WCSession,
        didReceiveMessage message: [String: Any],
        replyHandler: @escaping ([String: Any]) -> Void
    ) {
        let replyBox = UncheckedWatchReplyHandler(replyHandler)
        guard let decoded = try? WatchMessageCodec.decode(from: message) else {
            let fallback = WatchApprovalDecisionResponse(
                approvalId: "invalid",
                nonce: "invalid-nonce",
                status: .error,
                message: "Rejected invalid Watch message."
            )
            let dict = (try? WatchMessageCodec.encodeToDictionary(.approvalDecisionResponse(fallback))) ?? [:]
            replyBox.reply(dict)
            return
        }
        Task { @MainActor in
            await WatchConnectivityBridge.shared.handleIncomingMessage(decoded, replyBox: replyBox)
        }
    }
}

#else

/// Zero-overhead no-op stub compiled on `FreeDev` and default SwiftPM/`x86sim` builds
/// so `FreeDev` stays completely unaffected and free of WatchConnectivity / paid entitlements.
@MainActor
public final class WatchConnectivityBridge {
    public static let shared = WatchConnectivityBridge()

    public init() {}

    public func activate() {}
    public func syncInitialState(activeProfile: ServerProfile?, isLocked: Bool) {}
    public func handleAppLockChanged(isLocked: Bool, activeProfile: ServerProfile?) {}
    public func handleAuthenticatedChanged(_ authenticated: Bool, for profile: ServerProfile?, isLocked: Bool) {}
    public func handleServerSwitched(to profile: ServerProfile?, isLocked: Bool) {}
    public func handleServerDeleted(_ deletedProfile: ServerProfile, remainingActiveProfile: ServerProfile?) {}
    public func handleSummarySnapshotUpdated(_ snapshot: WidgetSummarySnapshot, profile: ServerProfile?, isLocked: Bool) {}
    public func handleApprovalBannerShown(_ banner: ApprovalBannerPayload, for profile: ServerProfile?, isLocked: Bool) {}
    public func handleApprovalBannerDismissed(approvalID: String, isLocked: Bool) {}
}

#endif
#endif
