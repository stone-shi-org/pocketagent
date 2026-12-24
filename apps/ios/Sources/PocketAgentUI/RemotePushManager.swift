#if canImport(UIKit)
import Foundation
import PocketAgentCore
import Security
import UIKit
import UserNotifications
import WebKit

/// Minimal `UIApplicationDelegate` bridging APNs device token callbacks into `RemotePushManager`.
@MainActor
public final class PocketAgentAppDelegate: NSObject, UIApplicationDelegate {
    public override init() {
        super.init()
    }

    public func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        LocalNotificationService.shared.configure()
        return true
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
}

/// Manages APNs registration, per-server token sync (re-registering on token refresh or
/// server switch, unregistering cleanly on logout/removal), and direct `URLSession`
/// submission of authenticated lock-screen Approve/Deny notification actions.
///
/// The opaque APNs device token is stored in Keychain (never in `UserDefaults` or logs).
/// Authentication relies strictly on the `HttpOnly` session cookie stored in
/// `WKWebsiteDataStore.default().httpCookieStore` (`pocketagent_sid` or `pocketagent_hub_sid`).
@MainActor
public final class RemotePushManager: ObservableObject {
    public static let shared = RemotePushManager()

    private static let lastRegisteredURLKey = "com.shifamily.pocketagent.apns.registeredURL.v1"
    private static let keychainService = "com.shifamily.pocketagent.apns"
    private static let keychainAccount = "device-token"

    @Published public private(set) var isRegisteredWithServer = false
    @Published public private(set) var lastRegistrationError: String?

    private var deviceTokenHex: String?
    private var registeredServerURL: String?
    private var activeProfile: ServerProfile?
    private var isAuthenticated = false

    private let defaults: UserDefaults
    private let session: URLSession

    public init(defaults: UserDefaults = .standard, session: URLSession = .shared) {
        self.defaults = defaults
        self.session = session
        self.registeredServerURL = defaults.string(forKey: Self.lastRegisteredURLKey)
        self.deviceTokenHex = Self.loadTokenFromKeychain()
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
        let changed = deviceTokenHex != hex
        deviceTokenHex = hex
        lastRegistrationError = nil
        Self.saveTokenToKeychain(hex)
        if let activeProfile {
            syncRegistration(for: activeProfile, force: changed)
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
            }
        } else if wasAuthenticated, let target = profile ?? activeProfile {
            let url = target.urlString
            Task { @MainActor in
                await self.performUnregister(baseURLString: url)
            }
        } else {
            isRegisteredWithServer = false
        }
    }

    /// Keeps server-side `native_push_devices` aligned with `profile`, unregistering the
    /// previously registered server first when switching servers.
    public func syncRegistration(for profile: ServerProfile?, force: Bool = false) {
        activeProfile = profile

        let previousURL = registeredServerURL
        let nextURL = profile?.urlString

        if let previousURL, previousURL != nextURL {
            Task { @MainActor in
                await self.performUnregister(baseURLString: previousURL)
            }
        }

        guard let nextURL else {
            isRegisteredWithServer = false
            return
        }
        if isAuthenticated {
            requestAuthorizationAndRegister()
        }
        guard let token = deviceTokenHex else { return }
        if !force && registeredServerURL == nextURL && isRegisteredWithServer {
            return
        }

        Task { @MainActor in
            await self.performRegister(baseURLString: nextURL, deviceToken: token)
        }
    }

    /// Cleanly unregisters this device before a server profile is deleted.
    public func unregister(from profile: ServerProfile) {
        let url = profile.urlString
        Task { @MainActor in
            await self.performUnregister(baseURLString: url)
        }
    }

    /// Submits an authenticated lock-screen Allow/Deny approval decision directly via `URLSession`.
    ///
    /// Returns `.needsReauth` whenever the active/target server has no valid session cookie
    /// in `WKWebsiteDataStore.default()` or answers 401/403 so the caller can fall back to
    /// opening `#/h/<hostId>/s/<sessionId>` for sign-in and manual confirmation.
    public func submitApprovalDecision(
        target: ApprovalDecisionTarget,
        allow: Bool,
        expectedOrigin: Origin?
    ) async -> ApprovalActionOutcome {
        guard let profile = resolveTargetProfile(expectedOrigin: expectedOrigin),
              let baseURL = profile.url else {
            return .needsReauth
        }

        guard let cookieHeader = await sessionCookieHeader(for: baseURL) else {
            return .needsReauth
        }

        guard let request = NativePushRequestBuilder.approvalDecisionRequest(
            baseURLString: profile.urlString,
            target: target,
            allow: allow,
            cookieHeader: cookieHeader
        ) else {
            return .failed
        }

        do {
            // Use `bytes(for:)` so streaming SSE endpoints (planner approval resume)
            // report their HTTP status immediately instead of waiting for the whole turn.
            let (_, response) = try await session.bytes(for: request)
            guard let http = response as? HTTPURLResponse else {
                return .failed
            }
            switch http.statusCode {
            case 200...299:
                return .resolved
            case 401, 403:
                return .needsReauth
            case 404:
                return .alreadyResolved
            case 409:
                return .requiresInApp
            default:
                return .failed
            }
        } catch {
            return .failed
        }
    }

    private func resolveTargetProfile(expectedOrigin: Origin?) -> ServerProfile? {
        if let expectedOrigin {
            if let activeProfile, activeProfile.origin == expectedOrigin {
                return activeProfile
            }
            let persisted = ServerStore()
            return persisted.profiles.first { $0.origin == expectedOrigin }
        }
        if let activeProfile {
            return activeProfile
        }
        return ServerStore().activeProfile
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
            let (_, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else { return }
            if (200...299).contains(http.statusCode) {
                registeredServerURL = baseURLString
                isRegisteredWithServer = true
                lastRegistrationError = nil
                defaults.set(baseURLString, forKey: Self.lastRegisteredURLKey)
            } else if http.statusCode == 401 || http.statusCode == 403 {
                isRegisteredWithServer = false
            }
        } catch {
            // Network errors during background registration are retried on next launch/foreground.
        }
    }

    private func performUnregister(baseURLString: String) async {
        defer {
            if registeredServerURL == baseURLString {
                registeredServerURL = nil
                isRegisteredWithServer = false
                defaults.removeObject(forKey: Self.lastRegisteredURLKey)
            }
        }
        guard let token = deviceTokenHex,
              let baseURL = URL(string: baseURLString),
              let cookieHeader = await sessionCookieHeader(for: baseURL) else {
            return
        }
        let body = NativePushUnregisterRequest(deviceToken: token)
        guard let request = NativePushRequestBuilder.unregisterRequest(
            baseURLString: baseURLString,
            body: body,
            cookieHeader: cookieHeader
        ) else {
            return
        }
        _ = try? await session.data(for: request)
    }

    private func sessionCookieHeader(for url: URL) async -> String? {
        let cookies = await WKWebsiteDataStore.default().httpCookieStore.allCookies()
        return NativePushCookieFilter.cookieHeader(from: cookies, for: url)
    }

    // MARK: - Keychain storage for opaque APNs hex token

    private static func loadTokenFromKeychain() -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: keychainAccount,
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
            kSecAttrAccount as String: keychainAccount,
        ]
        SecItemDelete(baseQuery as CFDictionary)
        var addQuery = baseQuery
        addQuery[kSecValueData as String] = data
        addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        _ = SecItemAdd(addQuery as CFDictionary, nil)
    }
}
#endif
