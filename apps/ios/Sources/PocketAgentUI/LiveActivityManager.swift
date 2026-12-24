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

        if let existing = findActivity(forKey: key) {
            if request.phase.isTerminal {
                let policy: ActivityUIDismissalPolicy = .after(
                    Date().addingTimeInterval(LiveActivityConfig.endDismissalDelaySeconds)
                )
                Task { @MainActor [weak self] in
                    await existing.end(content, dismissalPolicy: policy)
                    await self?.unregisterTrackedToken(forKey: key)
                }
            } else {
                Task {
                    await existing.update(content)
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
        do {
            let activity = try Activity<PocketAgentActivityAttributes>.request(
                attributes: attributes,
                content: content,
                pushType: .token
            )
            observe(activity: activity, key: key, request: request, serverURL: profile.urlString)
        } catch {
            // Activity limit reached or disabled by user — ignore gracefully without crashing.
        }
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
        guard let existing = findActivity(forKey: key) else {
            Task { @MainActor [weak self] in
                await self?.unregisterTrackedToken(forKey: key)
            }
            return
        }
        let finalPhase = request.phase ?? (request.activityKind == .ci ? .cancelled : .completed)
        let state = LiveActivityContentState(
            phase: finalPhase,
            pendingApprovals: 0,
            progressPct: existing.content.state.progressPct,
            startedAtEpochSec: existing.content.state.startedAtEpochSec,
            updatedAtEpochSec: Int(Date().timeIntervalSince1970)
        )
        let content = ActivityContent(state: state, staleDate: nil)
        let policy: ActivityUIDismissalPolicy = request.immediate
            ? .immediate
            : .after(Date().addingTimeInterval(LiveActivityConfig.endDismissalDelaySeconds))
        Task { @MainActor [weak self] in
            await existing.end(content, dismissalPolicy: policy)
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
        if serverURL == nil {
            for activity in Activity<PocketAgentActivityAttributes>.activities {
                Task {
                    await activity.end(nil, dismissalPolicy: .immediate)
                }
            }
        } else {
            let keySet = Set(matchingKeys)
            for activity in Activity<PocketAgentActivityAttributes>.activities where keySet.contains(activity.attributes.trackingKey) {
                Task {
                    await activity.end(nil, dismissalPolicy: .immediate)
                }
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
    private func findActivity(forKey key: String) -> Activity<PocketAgentActivityAttributes>? {
        Activity<PocketAgentActivityAttributes>.activities.first {
            $0.attributes.trackingKey == key && ($0.activityState == .active || $0.activityState == .stale)
        }
    }

    private func observe(
        activity: Activity<PocketAgentActivityAttributes>,
        key: String,
        request: LiveActivitySyncRequest,
        serverURL: String
    ) {
        observationTasks.removeValue(forKey: key)?.cancel()
        let task = Task { @MainActor [weak self] in
            await withTaskGroup(of: Void.self) { group in
                group.addTask {
                    for await tokenData in activity.pushTokenUpdates {
                        let hex = NativePushTokenEncoder.hexString(from: tokenData)
                        guard NativePushTokenEncoder.isValidHexToken(hex) else { continue }
                        await self?.registerToken(
                            hex,
                            forKey: key,
                            activityKind: request.activityKind,
                            targetID: request.targetID,
                            hostID: request.hostID,
                            serverURL: serverURL
                        )
                    }
                }
                group.addTask {
                    for await state in activity.activityStateUpdates {
                        if state == .ended || state == .dismissed {
                            await self?.unregisterTrackedToken(forKey: key)
                            break
                        }
                    }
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
        if let prev = registeredTokens[key], prev.token != hex {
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
        _ = try? await session.data(for: urlReq)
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
        _ = try? await session.data(for: urlReq)
    }

    private func sessionCookieHeader(for url: URL) async -> String? {
        let cookies = await WKWebsiteDataStore.default().httpCookieStore.allCookies()
        return NativePushCookieFilter.cookieHeader(from: cookies, for: url)
    }
    #endif
}
#endif
