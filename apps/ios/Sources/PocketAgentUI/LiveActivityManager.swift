#if canImport(UIKit)
import Foundation
import PocketAgentCore
import WebKit
#if canImport(ActivityKit) && PAID_RELEASE
import ActivityKit
#endif

/// Manages on-device ActivityKit Live Activities and syncs their APNs push-to-update
/// tokens with `POST /api/push/native/live-activity/{register,unregister}`.
///
/// Active strictly on `PaidRelease` builds where `ActivityKit` is available; compiles
/// to a lightweight no-op stub on `FreeDev`, SwiftPM, and `xtool`/`x86sim` builds.
///
/// Swift 6 concurrency note: `Activity<Attributes>` is not `Sendable`, and its
/// `update`/`end`/`pushTokenUpdates`/`activityStateUpdates` APIs are nonisolated.
/// Only `Sendable` activity IDs (`String`), `LiveActivityContentState`, and
/// `ActivityContent` cross task boundaries; lookups happen inside `nonisolated`
/// helpers right where each async call runs.
@MainActor
public final class LiveActivityManager: ObservableObject {
    public static let shared = LiveActivityManager()

    #if canImport(ActivityKit) && PAID_RELEASE
    public static let isSupportedOnCurrentBuild = true
    #else
    public static let isSupportedOnCurrentBuild = false
    #endif

    private let session: URLSession
    private var registeredTokens: [String: (token: String, serverURL: String)] = [:]
    private var observationTasks: [String: Task<Void, Never>] = [:]

    public init(session: URLSession = .shared) {
        self.session = session
    }

    public var bundleIdentifier: String {
        Bundle.main.bundleIdentifier ?? NativePushConfig.defaultBundleID
    }

    public var configuredRelayURL: String? {
        guard let raw = Bundle.main.object(forInfoDictionaryKey: NativePushConfig.relayURLInfoPlistKey) as? String else {
            return nil
        }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    /// Number of currently active (or stale) on-device ActivityKit Live Activities.
    public var activeActivityCount: Int {
        #if canImport(ActivityKit) && PAID_RELEASE
        return Self.currentActiveActivityCount()
        #else
        return 0
        #endif
    }

    public func sync(_ request: LiveActivitySyncRequest, profile: ServerProfile?) {
        #if canImport(ActivityKit) && PAID_RELEASE
        guard let profile, ActivityAuthorizationInfo().areActivitiesEnabled else { return }
        let key = LiveActivityMapper.trackingKey(
            kind: request.activityKind,
            targetID: request.targetID,
            hostID: request.hostID
        )
        let nowSec = Int(Date().timeIntervalSince1970)
        let state = LiveActivityContentState(
            phase: request.phase,
            statusLabel: nil,
            pendingApprovals: request.pendingApprovals,
            progressPct: request.progressPct,
            startedAtEpochSec: request.startedAtEpochSec,
            updatedAtEpochSec: nowSec
        )
        let staleDate = request.phase.isTerminal ? nil : Date().addingTimeInterval(900)
        let relevance: Double = request.phase == .waitingApproval ? 1.0 : 0.5
        let content = ActivityContent(state: state, staleDate: staleDate, relevanceScore: relevance)

        if let existingID = Self.findActiveActivityID(forKey: key) {
            if request.phase.isTerminal {
                let dismissAfter = Date().addingTimeInterval(LiveActivityConfig.endDismissalDelaySeconds)
                Task { @MainActor [weak self] in
                    await Self.endActivity(id: existingID, content: content, dismissAt: dismissAfter, immediate: false)
                    await self?.unregisterTrackedToken(forKey: key)
                }
            } else {
                Task {
                    await Self.updateActivity(id: existingID, content: content)
                }
            }
            return
        }

        guard !request.phase.isTerminal else { return }
        let attributes = PocketAgentActivityAttributes(
            activityKind: request.activityKind,
            targetID: request.targetID,
            hostID: request.hostID,
            displayTitle: request.displayTitle,
            deepLinkHash: request.deepLinkHash,
            startedAtEpochSec: request.startedAtEpochSec ?? nowSec
        )
        guard let activityID = Self.requestActivity(attributes: attributes, content: content) else {
            return
        }
        observe(activityID: activityID, key: key, request: request, serverURL: profile.urlString)
        #else
        _ = (request, profile)
        #endif
    }

    public func end(_ request: LiveActivityEndRequest, profile: ServerProfile?) {
        #if canImport(ActivityKit) && PAID_RELEASE
        _ = profile
        let key = LiveActivityMapper.trackingKey(
            kind: request.activityKind,
            targetID: request.targetID,
            hostID: request.hostID
        )
        guard let existing = Self.findActiveActivitySnapshot(forKey: key) else {
            Task { @MainActor [weak self] in
                await self?.unregisterTrackedToken(forKey: key)
            }
            return
        }
        let finalPhase = request.phase ?? (request.activityKind == .ci ? .cancelled : .completed)
        let state = LiveActivityContentState(
            phase: finalPhase,
            pendingApprovals: 0,
            progressPct: existing.progressPct,
            startedAtEpochSec: existing.startedAtEpochSec,
            updatedAtEpochSec: Int(Date().timeIntervalSince1970)
        )
        let content = ActivityContent(state: state, staleDate: nil)
        let dismissAfter = Date().addingTimeInterval(LiveActivityConfig.endDismissalDelaySeconds)
        let immediate = request.immediate
        Task { @MainActor [weak self] in
            await Self.endActivity(id: existing.id, content: content, dismissAt: dismissAfter, immediate: immediate)
            await self?.unregisterTrackedToken(forKey: key)
        }
        #else
        _ = (request, profile)
        #endif
    }

    public func endAll(forServerURL serverURL: String? = nil) {
        #if canImport(ActivityKit) && PAID_RELEASE
        let matchingKeys: [String]
        if let serverURL {
            matchingKeys = registeredTokens.compactMap { $0.value.serverURL == serverURL ? $0.key : nil }
        } else {
            matchingKeys = Array(registeredTokens.keys)
        }
        for key in matchingKeys {
            observationTasks.removeValue(forKey: key)?.cancel()
            Task { @MainActor [weak self] in
                await self?.unregisterTrackedToken(forKey: key)
            }
        }
        let idsToEnd: [String]
        if serverURL == nil {
            idsToEnd = Self.allActivityIDs(matchingKeys: nil)
        } else {
            idsToEnd = Self.allActivityIDs(matchingKeys: Set(matchingKeys))
        }
        for activityID in idsToEnd {
            Task {
                await Self.endActivity(id: activityID, content: nil, dismissAt: Date(), immediate: true)
            }
        }
        #else
        _ = serverURL
        #endif
    }

    public func handleServerDeleted(_ profile: ServerProfile) {
        endAll(forServerURL: profile.urlString)
    }

    public func setAuthenticated(_ authenticated: Bool, for profile: ServerProfile?) {
        guard !authenticated else { return }
        endAll(forServerURL: profile?.urlString)
    }

    #if canImport(ActivityKit) && PAID_RELEASE
    private nonisolated static func currentActiveActivityCount() -> Int {
        Activity<PocketAgentActivityAttributes>.activities.filter {
            $0.activityState == .active || $0.activityState == .stale
        }.count
    }

    private struct ActiveActivitySnapshot: Sendable {
        let id: String
        let progressPct: Int?
        let startedAtEpochSec: Int?
    }

    private nonisolated static func findActiveActivityID(forKey key: String) -> String? {
        Activity<PocketAgentActivityAttributes>.activities.first {
            $0.attributes.trackingKey == key && ($0.activityState == .active || $0.activityState == .stale)
        }?.id
    }

    private nonisolated static func findActiveActivitySnapshot(forKey key: String) -> ActiveActivitySnapshot? {
        guard let activity = Activity<PocketAgentActivityAttributes>.activities.first(where: {
            $0.attributes.trackingKey == key && ($0.activityState == .active || $0.activityState == .stale)
        }) else {
            return nil
        }
        return ActiveActivitySnapshot(
            id: activity.id,
            progressPct: activity.content.state.progressPct,
            startedAtEpochSec: activity.content.state.startedAtEpochSec
        )
    }

    private nonisolated static func allActivityIDs(matchingKeys: Set<String>?) -> [String] {
        Activity<PocketAgentActivityAttributes>.activities.compactMap { activity in
            if let matchingKeys, !matchingKeys.contains(activity.attributes.trackingKey) {
                return nil
            }
            return activity.id
        }
    }

    private nonisolated static func requestActivity(
        attributes: PocketAgentActivityAttributes,
        content: ActivityContent<LiveActivityContentState>
    ) -> String? {
        do {
            let activity = try Activity<PocketAgentActivityAttributes>.request(
                attributes: attributes,
                content: content,
                pushType: .token
            )
            return activity.id
        } catch {
            // Activity limit reached or disabled by user — ignore gracefully without crashing.
            return nil
        }
    }

    private nonisolated static func updateActivity(
        id: String,
        content: ActivityContent<LiveActivityContentState>
    ) async {
        guard let activity = Activity<PocketAgentActivityAttributes>.activities.first(where: { $0.id == id }) else {
            return
        }
        await activity.update(content)
    }

    private nonisolated static func endActivity(
        id: String,
        content: ActivityContent<LiveActivityContentState>?,
        dismissAt: Date,
        immediate: Bool
    ) async {
        guard let activity = Activity<PocketAgentActivityAttributes>.activities.first(where: { $0.id == id }) else {
            return
        }
        let policy: ActivityUIDismissalPolicy = immediate ? .immediate : .after(dismissAt)
        await activity.end(content, dismissalPolicy: policy)
    }

    private nonisolated static func observePushTokens(
        activityID: String,
        onToken: @escaping @Sendable (Data) async -> Void
    ) async {
        guard let activity = Activity<PocketAgentActivityAttributes>.activities.first(where: { $0.id == activityID }) else {
            return
        }
        if let initial = activity.pushToken {
            await onToken(initial)
        }
        for await tokenData in activity.pushTokenUpdates {
            await onToken(tokenData)
        }
    }

    private nonisolated static func observeActivityState(
        activityID: String,
        onEnded: @escaping @Sendable () async -> Void
    ) async {
        guard let activity = Activity<PocketAgentActivityAttributes>.activities.first(where: { $0.id == activityID }) else {
            return
        }
        for await state in activity.activityStateUpdates {
            if state == .ended || state == .dismissed {
                await onEnded()
                break
            }
        }
    }

    private func observe(
        activityID: String,
        key: String,
        request: LiveActivitySyncRequest,
        serverURL: String
    ) {
        observationTasks.removeValue(forKey: key)?.cancel()
        let activityKind = request.activityKind
        let targetID = request.targetID
        let hostID = request.hostID
        let onToken: @Sendable (Data) async -> Void = { [weak self] tokenData in
            let hex = NativePushTokenEncoder.hexString(from: tokenData)
            guard NativePushTokenEncoder.isValidHexToken(hex) else { return }
            await self?.registerToken(
                hex,
                forKey: key,
                activityKind: activityKind,
                targetID: targetID,
                hostID: hostID,
                serverURL: serverURL
            )
        }
        let onEnded: @Sendable () async -> Void = { [weak self] in
            await self?.unregisterTrackedToken(forKey: key)
        }
        let task = Task {
            await withTaskGroup(of: Void.self) { group in
                group.addTask {
                    await Self.observePushTokens(activityID: activityID, onToken: onToken)
                }
                group.addTask {
                    await Self.observeActivityState(activityID: activityID, onEnded: onEnded)
                }
            }
        }
        observationTasks[key] = task
    }

    private func registerToken(
        _ hex: String,
        forKey key: String,
        activityKind: LiveActivityKind,
        targetID: String,
        hostID: String?,
        serverURL: String
    ) async {
        if let prev = registeredTokens[key] {
            if prev.token == hex && prev.serverURL == serverURL {
                return
            }
            await postUnregister(token: prev.token, serverURL: prev.serverURL)
        }
        registeredTokens[key] = (token: hex, serverURL: serverURL)

        guard let baseURL = URL(string: serverURL),
              let cookieHeader = await sessionCookieHeader(for: baseURL) else {
            return
        }
        let body = LiveActivityRegisterRequest(
            pushToken: hex,
            activityKind: activityKind,
            targetID: targetID,
            hostID: hostID,
            environment: NativePushConfig.buildEnvironment,
            bundleID: bundleIdentifier,
            relayURL: configuredRelayURL
        )
        guard let urlReq = LiveActivityMapper.registerRequest(
            baseURLString: serverURL,
            body: body,
            cookieHeader: cookieHeader
        ) else {
            return
        }
        let delegate = OriginGuard(allowedURLString: serverURL).map {
            SameOriginRedirectDelegate(originGuard: $0)
        }
        _ = try? await session.data(for: urlReq, delegate: delegate)
    }

    private func unregisterTrackedToken(forKey key: String) async {
        guard let entry = registeredTokens.removeValue(forKey: key) else { return }
        observationTasks.removeValue(forKey: key)?.cancel()
        await postUnregister(token: entry.token, serverURL: entry.serverURL)
    }

    private func postUnregister(token: String, serverURL: String) async {
        guard let baseURL = URL(string: serverURL),
              let cookieHeader = await sessionCookieHeader(for: baseURL),
              let urlReq = LiveActivityMapper.unregisterRequest(
                  baseURLString: serverURL,
                  body: LiveActivityUnregisterRequest(pushToken: token),
                  cookieHeader: cookieHeader
              ) else {
            return
        }
        let delegate = OriginGuard(allowedURLString: serverURL).map {
            SameOriginRedirectDelegate(originGuard: $0)
        }
        _ = try? await session.data(for: urlReq, delegate: delegate)
    }

    private func sessionCookieHeader(for url: URL) async -> String? {
        let cookies = await WKWebsiteDataStore.default().httpCookieStore.allCookies()
        return NativePushCookieFilter.cookieHeader(from: cookies, for: url)
    }
    #endif
}
#endif
