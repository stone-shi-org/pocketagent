#if canImport(UIKit)
import Foundation
import PocketAgentCore
import Security
import UIKit
import UserNotifications
import WebKit

/// Minimal `UIApplicationDelegate` bridging APNs device token callbacks and
/// Home Screen Quick Actions (`Quick Capture`, `Voice Mode`, `Attention Inbox`,
/// `Scan Document`) into the app shell.
@MainActor
public final class PocketAgentAppDelegate: NSObject, UIApplicationDelegate {
    public override init() {
        super.init()
    }

    public func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        if UIDevice.current.userInterfaceIdiom == .phone {
            UIWindow.appearance().overrideUserInterfaceStyle = .light
        }
        WebCacheManager.shared.configureSharedCache()
        LocalNotificationService.shared.configure()
        WatchConnectivityBridge.shared.activate()
        HomeQuickActionsManager.registerShortcutItems(on: application)
        if let shortcutItem = launchOptions?[.shortcutItem] as? UIApplicationShortcutItem {
            Self.routeShortcutItem(shortcutItem)
        }
        return true
    }

    public func application(
        _ application: UIApplication,
        configurationForConnecting connectingSceneSession: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneConfiguration {
        if let shortcutItem = options.shortcutItem {
            Self.routeShortcutItem(shortcutItem)
        }
        let configuration = UISceneConfiguration(name: nil, sessionRole: connectingSceneSession.role)
        configuration.delegateClass = PocketAgentSceneDelegate.self
        return configuration
    }

    public func application(
        _ application: UIApplication,
        didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
    ) {
        RemotePushManager.shared.didRegisterForRemoteNotifications(deviceToken: deviceToken)
    }

    public func application(
        _ application: UIApplication,
        didFailToRegisterForRemoteNotificationsWithError error: Error
    ) {
        RemotePushManager.shared.didFailToRegisterForRemoteNotifications(error: error)
    }

    @discardableResult
    static func routeShortcutItem(_ shortcutItem: UIApplicationShortcutItem) -> Bool {
        HomeQuickActionsManager.handleShortcutItem(shortcutItem)
    }
}

/// Scene delegate forwarding Home Screen App Icon Quick Actions into `PendingIntentRouter`
/// (which obeys `AppLockPolicy` deferral in `RootShellView`).
@MainActor
public final class PocketAgentSceneDelegate: NSObject, UIWindowSceneDelegate {
    public func windowScene(
        _ windowScene: UIWindowScene,
        performActionFor shortcutItem: UIApplicationShortcutItem,
        completionHandler: @escaping (Bool) -> Void
    ) {
        completionHandler(PocketAgentAppDelegate.routeShortcutItem(shortcutItem))
    }
}

/// Keychain-backed persistence for `NativePushRegistrationState` (keeps APNs device tokens
/// and queued unregister retries strictly out of `UserDefaults`).
private struct KeychainNativePushStatePersistence: NativePushStatePersistence {
    let service: String
    let account: String

    func load() -> Data? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess, let data = item as? Data else {
            return nil
        }
        return data
    }

    func save(_ data: Data) {
        let baseQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(baseQuery as CFDictionary)
        var addQuery = baseQuery
        addQuery[kSecValueData as String] = data
        addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        _ = SecItemAdd(addQuery as CFDictionary, nil)
    }
}

/// Manages APNs registration, per-server opaque `serverId` tracking, persistent retry of
/// failed unregisters, and direct `URLSession` submission of authenticated lock-screen
/// Approve/Deny notification actions strictly against the originating server.
///
/// The opaque APNs device token and registration state are stored in Keychain (never in
/// `UserDefaults` or logs). Authentication relies strictly on the `HttpOnly` session cookie
/// stored in `WKWebsiteDataStore.default().httpCookieStore` (`pocketagent_sid` or
/// `pocketagent_hub_sid`).
@MainActor
public final class RemotePushManager: ObservableObject {
    public static let shared = RemotePushManager()

    private static let legacyRegisteredURLKey = "com.shifamily.pocketagent.apns.registeredURL.v1"
    private static let keychainService = "com.shifamily.pocketagent.apns"
    private static let tokenAccount = "device-token"
    private static let stateAccount = "registration-state-v1"

    @Published public private(set) var isRegisteredWithServer = false
    @Published public private(set) var lastRegistrationError: String?

    private var deviceTokenHex: String?
    private var state: NativePushRegistrationState
    private var activeProfile: ServerProfile?
    private var isAuthenticated = false
    private var inFlightUnregisters: Set<String> = []
    private var deletedServerURLsPendingPrune: Set<String> = []

    private let persistence: NativePushStatePersistence
    private let session: URLSession

    public init(
        defaults: UserDefaults = .standard,
        persistence: NativePushStatePersistence? = nil,
        session: URLSession = .shared
    ) {
        let stateStore = persistence ?? KeychainNativePushStatePersistence(
            service: Self.keychainService,
            account: Self.stateAccount
        )
        self.persistence = stateStore
        self.session = session
        self.deviceTokenHex = Self.loadTokenFromKeychain()

        if let data = stateStore.load(),
           let decoded = try? JSONDecoder().decode(NativePushRegistrationState.self, from: data) {
            var loaded = decoded
            loaded.pruneExpiredPendingUnregisters()
            self.state = loaded
        } else {
            var initial = NativePushRegistrationState()
            if let legacyURL = defaults.string(forKey: Self.legacyRegisteredURLKey) {
                initial.registeredServerURL = (try? ServerURLNormalizer.normalize(legacyURL)) ?? legacyURL
                defaults.removeObject(forKey: Self.legacyRegisteredURLKey)
            }
            self.state = initial
        }
        persistState()
    }

    public var bundleIdentifier: String {
        Bundle.main.bundleIdentifier ?? NativePushConfig.defaultBundleID
    }

    public var knownServerIDsByURL: [String: String] {
        state.serverIDsByURL
    }

    public var pendingUnregisterServerURLs: Set<String> {
        state.pendingUnregisterURLs()
    }

    public var configuredRelayURL: String? {
        guard let raw = Bundle.main.object(forInfoDictionaryKey: NativePushConfig.relayURLInfoPlistKey) as? String else {
            return nil
        }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    /// Strictly redacted 8-hex-character APNs device token prefix for Diagnostics (`a1b2c3d4…`).
    /// Never exposes the full APNs device token.
    public var redactedTokenPrefix: String? {
        DiagnosticsSanitizer.redactedTokenPrefix(deviceTokenHex)
    }

    /// Timestamp of the last successful APNs token registration for `profile` (non-secret).
    /// Returns `nil` when APNs is not registered with that specific server.
    public func lastSyncedAt(for profile: ServerProfile?) -> Date? {
        guard let profile else { return nil }
        let normalized = (try? ServerURLNormalizer.normalize(profile.urlString)) ?? profile.urlString
        guard state.registeredServerURL == normalized else { return nil }
        return state.lastRegisteredAt
    }

    /// Timestamp of the last successful APNs token registration with the currently active server.
    public var lastSyncedAt: Date? {
        lastSyncedAt(for: activeProfile)
    }

    /// Sanitized APNs registration state for the Diagnostics sheet.
    public var diagnosticsAPNsState: DiagnosticsAPNsState {
        guard NativePushConfig.isApnsBuildEnabled else {
            return .unavailableInBuildTier
        }
        if let err = lastRegistrationError, !err.isEmpty {
            return .failed(DiagnosticsSanitizer.sanitizeShortReason(err))
        }
        if isRegisteredWithServer {
            return .registered
        }
        if deviceTokenHex != nil {
            return .tokenPendingSync
        }
        return .unregistered
    }

    /// Requests user notification permission (once, when undetermined) and asks UIKit
    /// for an APNs device token on `PaidRelease` device builds.
    public func requestAuthorizationAndRegister() {
        guard NativePushConfig.isApnsBuildEnabled else { return }
        #if targetEnvironment(simulator)
        return
        #else
        Task { @MainActor in
            let center = UNUserNotificationCenter.current()
            let settings = await center.notificationSettings()
            let authorized: Bool
            switch settings.authorizationStatus {
            case .authorized, .provisional, .ephemeral:
                authorized = true
            case .notDetermined:
                authorized = (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) ?? false
            case .denied:
                authorized = false
            @unknown default:
                authorized = false
            }
            guard authorized else { return }
            UIApplication.shared.registerForRemoteNotifications()
        }
        #endif
    }

    public func didRegisterForRemoteNotifications(deviceToken: Data) {
        let hex = NativePushTokenEncoder.hexString(from: deviceToken)
        guard NativePushTokenEncoder.isValidHexToken(hex) else { return }
        let previousToken = deviceTokenHex
        let changed = previousToken != hex
        if changed, let previousToken, let registeredURL = state.registeredServerURL {
            state.enqueueUnregister(serverURL: registeredURL, deviceToken: previousToken)
            persistState()
        }
        deviceTokenHex = hex
        lastRegistrationError = nil
        Self.saveTokenToKeychain(hex)
        if let activeProfile {
            syncRegistration(for: activeProfile, force: changed)
        } else {
            scheduleFlushPendingUnregisters()
        }
    }

    public func didFailToRegisterForRemoteNotifications(error: Error) {
        // Expected on FreeDev (no `aps-environment` entitlement) or simulators without APNs.
        if NativePushConfig.isApnsBuildEnabled {
            lastRegistrationError = error.localizedDescription
        }
    }

    /// Updates authentication state signaled from the web app via `window.__pocketAgentNative`.
    public func setAuthenticated(_ authenticated: Bool, for profile: ServerProfile?) {
        let wasAuthenticated = isAuthenticated
        isAuthenticated = authenticated
        if let profile {
            activeProfile = profile
        }
        if authenticated {
            requestAuthorizationAndRegister()
            if let target = profile ?? activeProfile {
                syncRegistration(for: target, force: !wasAuthenticated || !isRegisteredWithServer)
            } else {
                scheduleFlushPendingUnregisters()
            }
        } else if wasAuthenticated, let target = profile ?? activeProfile {
            isRegisteredWithServer = false
            enqueueUnregisterIfPossible(for: target.urlString, pruneServerID: false)
            scheduleFlushPendingUnregisters()
        } else {
            isRegisteredWithServer = false
            scheduleFlushPendingUnregisters()
        }
    }

    /// Keeps server-side `native_push_devices` aligned with `profile`, persisting and retrying
    /// any unregister request that fails when switching servers.
    public func syncRegistration(for profile: ServerProfile?, force: Bool = false) {
        activeProfile = profile

        let previousURL = state.registeredServerURL
        let nextURL = profile.map { (try? ServerURLNormalizer.normalize($0.urlString)) ?? $0.urlString }

        if let previousURL, previousURL != nextURL {
            isRegisteredWithServer = false
            let tokenToDrop = state.registeredDeviceToken ?? deviceTokenHex
            if let tokenToDrop {
                state.enqueueUnregister(serverURL: previousURL, deviceToken: tokenToDrop)
                persistState()
            }
        }

        scheduleFlushPendingUnregisters()

        guard let nextURL else {
            isRegisteredWithServer = false
            return
        }
        if isAuthenticated {
            requestAuthorizationAndRegister()
        }
        guard let token = deviceTokenHex else { return }

        let missingServerID = state.serverID(for: nextURL) == nil
        let tokenChanged = state.registeredDeviceToken != token
        let urlChanged = state.registeredServerURL != nextURL
        if !force && !urlChanged && !tokenChanged && isRegisteredWithServer && !missingServerID {
            return
        }

        Task { @MainActor in
            await self.performRegister(baseURLString: nextURL, deviceToken: token)
        }
    }

    /// Cleanly unregisters this device before a server profile is deleted, retrying on failure.
    public func unregister(from profile: ServerProfile) {
        let normalized = (try? ServerURLNormalizer.normalize(profile.urlString)) ?? profile.urlString
        deletedServerURLsPendingPrune.insert(normalized)
        if state.registeredServerURL == normalized {
            isRegisteredWithServer = false
        }
        enqueueUnregisterIfPossible(for: normalized, pruneServerID: true)
        scheduleFlushPendingUnregisters()
    }

    /// Resolves a saved server's origin from an opaque APNs `serverId` for tap/open deep-linking.
    public func origin(forServerID serverID: String?) -> Origin? {
        guard let serverID else { return nil }
        let profiles = ServerStore().profiles
        return NativePushServerMatcher.profile(
            forServerID: serverID,
            profiles: profiles,
            activeProfile: activeProfile,
            serverIDsByURL: state.serverIDsByURL
        )?.origin
    }

    /// Submits an authenticated lock-screen Allow/Deny approval decision directly via `URLSession`
    /// ONLY to the server whose opaque `serverId` (or `expectedOrigin`) matches the notification.
    ///
    /// Never posts to a mismatched or unverified active server, and never treats HTTP 404 as
    /// `.alreadyResolved` unless the server identity matched.
    public func submitApprovalDecision(
        target: ApprovalDecisionTarget,
        allow: Bool,
        expectedOrigin: Origin?,
        payloadServerID: String?
    ) async -> ApprovalActionResult {
        var profiles = ServerStore().profiles
        if let activeProfile, !profiles.contains(where: { $0.id == activeProfile.id }) {
            profiles.append(activeProfile)
        }

        let match = NativePushServerMatcher.resolve(
            profiles: profiles,
            activeProfile: activeProfile ?? profiles.first { $0.urlString == state.registeredServerURL },
            serverIDsByURL: state.serverIDsByURL,
            pendingUnregisterURLs: state.pendingUnregisterURLs(),
            payloadServerID: payloadServerID,
            expectedOrigin: expectedOrigin
        )

        let profile: ServerProfile
        let verifiedIdentity: Bool
        switch match {
        case .matched(let matchedProfile, let verified):
            profile = matchedProfile
            verifiedIdentity = verified
        case .mismatched(let suggested):
            return ApprovalActionResult(outcome: .serverMismatch, targetOrigin: suggested?.origin)
        case .unverified(let suggested):
            return ApprovalActionResult(outcome: .unverifiedServer, targetOrigin: suggested?.origin)
        }

        guard let baseURL = profile.url else {
            return ApprovalActionResult(outcome: .needsReauth, targetOrigin: profile.origin)
        }

        guard let cookieHeader = await sessionCookieHeader(for: baseURL) else {
            return ApprovalActionResult(outcome: .needsReauth, targetOrigin: profile.origin)
        }

        guard let request = NativePushRequestBuilder.approvalDecisionRequest(
            baseURLString: profile.urlString,
            target: target,
            allow: allow,
            cookieHeader: cookieHeader
        ) else {
            return ApprovalActionResult(outcome: .failed, targetOrigin: profile.origin)
        }

        do {
            let delegate = OriginGuard(allowedURLString: profile.urlString).map {
                SameOriginRedirectDelegate(originGuard: $0)
            }
            // Use `bytes(for:delegate:)` so streaming SSE endpoints (planner approval resume)
            // report their HTTP status immediately and honor same-origin redirects + mTLS.
            let (_, response) = try await session.bytes(for: request, delegate: delegate)
            if delegate?.didBlockCrossOriginRedirect == true {
                return ApprovalActionResult(outcome: .failed, targetOrigin: profile.origin)
            }
            guard let http = response as? HTTPURLResponse else {
                return ApprovalActionResult(outcome: .failed, targetOrigin: profile.origin)
            }
            let outcome = ApprovalActionOutcome.fromHTTPStatus(
                http.statusCode,
                verifiedServerIdentity: verifiedIdentity
            )
            return ApprovalActionResult(outcome: outcome, targetOrigin: profile.origin)
        } catch {
            return ApprovalActionResult(outcome: .failed, targetOrigin: profile.origin)
        }
    }

    private func enqueueUnregisterIfPossible(for serverURLString: String, pruneServerID: Bool) {
        let normalized = (try? ServerURLNormalizer.normalize(serverURLString)) ?? serverURLString
        let token = (state.registeredServerURL == normalized ? state.registeredDeviceToken : nil)
            ?? deviceTokenHex
        if let token {
            state.enqueueUnregister(serverURL: normalized, deviceToken: token)
        } else if pruneServerID {
            state.serverIDsByURL.removeValue(forKey: normalized)
            if state.registeredServerURL == normalized {
                state.registeredServerURL = nil
                state.registeredDeviceToken = nil
            }
        }
        persistState()
    }

    private func scheduleFlushPendingUnregisters() {
        state.pruneExpiredPendingUnregisters()
        persistState()
        let pending = state.pendingUnregisters
        guard !pending.isEmpty else { return }
        for entry in pending {
            guard !inFlightUnregisters.contains(entry.dedupeKey) else { continue }
            inFlightUnregisters.insert(entry.dedupeKey)
            Task { @MainActor in
                defer { self.inFlightUnregisters.remove(entry.dedupeKey) }
                await self.attemptUnregister(entry)
            }
        }
    }

    private func attemptUnregister(_ entry: PendingNativePushUnregister) async {
        guard let baseURL = URL(string: entry.serverURLString),
              let cookieHeader = await sessionCookieHeader(for: baseURL) else {
            // Keep persisted until a valid cookie is available or the entry expires.
            return
        }
        let body = NativePushUnregisterRequest(deviceToken: entry.deviceToken)
        guard let request = NativePushRequestBuilder.unregisterRequest(
            baseURLString: entry.serverURLString,
            body: body,
            cookieHeader: cookieHeader
        ) else {
            return
        }

        do {
            let delegate = OriginGuard(allowedURLString: entry.serverURLString).map {
                SameOriginRedirectDelegate(originGuard: $0)
            }
            let (_, response) = try await session.data(for: request, delegate: delegate)
            if delegate?.didBlockCrossOriginRedirect == true { return }
            guard let http = response as? HTTPURLResponse else { return }
            if NativePushRegistrationState.shouldDropPendingUnregister(httpStatus: http.statusCode) {
                let pruneID = deletedServerURLsPendingPrune.remove(entry.serverURLString) != nil
                state.markUnregisterCompleted(
                    serverURL: entry.serverURLString,
                    deviceToken: entry.deviceToken,
                    pruneServerIDIfUnused: pruneID
                )
                persistState()
            }
        } catch {
            // Transient network error: retain `entry` in Keychain and retry on next sync/foreground.
        }
    }

    private func performRegister(baseURLString: String, deviceToken: String) async {
        guard let baseURL = URL(string: baseURLString),
              let cookieHeader = await sessionCookieHeader(for: baseURL) else {
            return
        }
        let body = NativePushRegisterRequest(
            deviceToken: deviceToken,
            environment: NativePushConfig.buildEnvironment,
            bundleId: bundleIdentifier,
            relayUrl: configuredRelayURL
        )
        guard let request = NativePushRequestBuilder.registerRequest(
            baseURLString: baseURLString,
            body: body,
            cookieHeader: cookieHeader
        ) else {
            return
        }

        do {
            let delegate = OriginGuard(allowedURLString: baseURLString).map {
                SameOriginRedirectDelegate(originGuard: $0)
            }
            let (_, response) = try await session.data(for: request, delegate: delegate)
            if delegate?.didBlockCrossOriginRedirect == true { return }
            guard let http = response as? HTTPURLResponse else { return }
            if (200...299).contains(http.statusCode) {
                deletedServerURLsPendingPrune.remove(baseURLString)
                state.recordRegistration(serverURL: baseURLString, deviceToken: deviceToken)
                isRegisteredWithServer = true
                lastRegistrationError = nil
                persistState()
                await fetchAndStoreServerID(baseURLString: baseURLString, cookieHeader: cookieHeader)
            } else if http.statusCode == 401 || http.statusCode == 403 {
                isRegisteredWithServer = false
            }
        } catch {
            // Network errors during background registration are retried on next launch/foreground.
        }
    }

    private func fetchAndStoreServerID(baseURLString: String, cookieHeader: String) async {
        guard let request = NativePushRequestBuilder.statusRequest(
            baseURLString: baseURLString,
            cookieHeader: cookieHeader
        ) else {
            return
        }
        do {
            let delegate = OriginGuard(allowedURLString: baseURLString).map {
                SameOriginRedirectDelegate(originGuard: $0)
            }
            let (data, response) = try await session.data(for: request, delegate: delegate)
            if delegate?.didBlockCrossOriginRedirect == true { return }
            guard let http = response as? HTTPURLResponse,
                  (200...299).contains(http.statusCode),
                  let decoded = try? JSONDecoder().decode(NativePushStatusResponse.self, from: data),
                  let serverID = decoded.native?.serverId else {
                return
            }
            state.recordServerID(serverID, for: baseURLString)
            persistState()
        } catch {
            // Retried automatically on next sync while `state.serverID(for:)` remains nil.
        }
    }

    private func sessionCookieHeader(for url: URL) async -> String? {
        let cookies = await WKWebsiteDataStore.default().httpCookieStore.allCookies()
        return NativePushCookieFilter.cookieHeader(from: cookies, for: url)
    }

    private func persistState() {
        if let encoded = try? JSONEncoder().encode(state) {
            persistence.save(encoded)
        }
    }

    // MARK: - Keychain storage for opaque APNs hex token

    private static func loadTokenFromKeychain() -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: tokenAccount,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess,
              let data = item as? Data,
              let token = String(data: data, encoding: .utf8),
              NativePushTokenEncoder.isValidHexToken(token) else {
            return nil
        }
        return token
    }

    private static func saveTokenToKeychain(_ token: String) {
        guard let data = token.data(using: .utf8) else { return }
        let baseQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: tokenAccount,
        ]
        SecItemDelete(baseQuery as CFDictionary)
        var addQuery = baseQuery
        addQuery[kSecValueData as String] = data
        addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        _ = SecItemAdd(addQuery as CFDictionary, nil)
    }
}
#endif
