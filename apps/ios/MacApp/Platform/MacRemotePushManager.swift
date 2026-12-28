#if os(macOS)
import AppKit
import Combine
import Foundation
import PocketAgentCore
import Security
import UserNotifications
import WebKit

/// App-private Keychain persistence for `NativePushRegistrationState` on macOS
/// (keeps APNs tokens and queued unregister retries strictly out of `UserDefaults`,
/// App Group files, iCloud KVS, and logs).
private struct KeychainMacNativePushStatePersistence: NativePushStatePersistence {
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

/// Manages native macOS APNs push registration (`PaidRelease` only, PA-429),
/// per-server opaque `serverId` tracking, persistent retry of failed unregisters,
/// and direct `URLSession` submission of explicit unlocked Allow/Deny notification
/// actions strictly against the originating server.
///
/// Security & build-tier invariants:
/// - On `FreeDev` / `FreeRelease` (`PocketAgentMac`), `NativePushConfig.isApnsBuildEnabled`
///   is `false` and `NSApplication.shared.registerForRemoteNotifications()` is never
///   compiled or invoked.
/// - Reuses existing `POST /api/push/native/{register,unregister}` and `GET /api/push/status`
///   with `bundleId = com.shifamily.pocketagent.macos` (zero new backend endpoints).
/// - Unregisters on logout, HTTP 401, server switch, server origin change, server deletion,
///   and token rotation; never logs raw APNs device tokens or cookies.
/// - Fails closed while App Lock is active: never submits Allow/Deny decisions while locked.
@MainActor
public final class MacRemotePushManager: ObservableObject {
    public static let shared = MacRemotePushManager()

    @Published public private(set) var isRegisteredWithServer = false
    @Published public private(set) var lastRegistrationError: String?

    private var deviceTokenHex: String?
    private var state: NativePushRegistrationState
    private var activeProfile: ServerProfile?
    private var isAuthenticated = false
    private var isLocked = false
    private var inFlightUnregisters: Set<String> = []
    private var deletedServerURLsPendingPrune: Set<String> = []

    private let persistence: NativePushStatePersistence
    private let cookieProvider: MacSessionCookieProvider
    private let session: URLSession

    public init(
        persistence: NativePushStatePersistence? = nil,
        cookieProvider: MacSessionCookieProvider = MacSessionCookieProvider(),
        session: URLSession = .shared
    ) {
        let stateStore = persistence ?? KeychainMacNativePushStatePersistence(
            service: MacPaidPushIdentifiers.keychainService,
            account: MacPaidPushIdentifiers.stateAccount
        )
        self.persistence = stateStore
        self.cookieProvider = cookieProvider
        self.session = session
        self.deviceTokenHex = Self.loadTokenFromKeychain()

        if let data = stateStore.load(),
           let decoded = try? JSONDecoder().decode(NativePushRegistrationState.self, from: data) {
            var loaded = decoded
            loaded.pruneExpiredPendingUnregisters()
            self.state = loaded
        } else {
            self.state = NativePushRegistrationState()
        }
        persistState()
    }

    public var bundleIdentifier: String {
        Bundle.main.bundleIdentifier ?? NativePushConfig.macOSDefaultBundleID
    }

    public var knownServerIDsByURL: [String: String] {
        state.serverIDsByURL
    }

    public var pendingUnregisterServerURLs: Set<String> {
        state.pendingUnregisterURLs()
    }

    public var configuredRelayURL: String? {
        MacAPNsRegistrationPolicy.validateRelayURL(
            Bundle.main.object(forInfoDictionaryKey: NativePushConfig.relayURLInfoPlistKey) as? String
        )
    }

    /// Strictly redacted 8-hex-character APNs device token prefix for Diagnostics (`a1b2c3d4…`).
    /// Never exposes the full APNs device token.
    public var redactedTokenPrefix: String? {
        DiagnosticsSanitizer.redactedTokenPrefix(deviceTokenHex)
    }

    /// Timestamp of the last successful APNs token registration for `profile` (non-secret).
    public func lastSyncedAt(for profile: ServerProfile?) -> Date? {
        guard let profile else { return nil }
        let normalized = (try? ServerURLNormalizer.normalize(profile.urlString)) ?? profile.urlString
        guard state.registeredServerURL == normalized else { return nil }
        return state.lastRegisteredAt
    }

    /// Sanitized APNs registration state for Diagnostics & Preferences.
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

    public func setLocked(_ locked: Bool, activeProfile: ServerProfile?) {
        self.isLocked = locked
        if let activeProfile {
            self.activeProfile = activeProfile
        }
        if !locked && isAuthenticated {
            requestAuthorizationAndRegister()
            if let target = activeProfile ?? self.activeProfile {
                syncRegistration(for: target)
            }
        }
    }

    /// Requests macOS notification permission (once, when undetermined) and calls
    /// `NSApplication.shared.registerForRemoteNotifications()` strictly on `PaidRelease`.
    public func requestAuthorizationAndRegister() {
        guard MacAPNsRegistrationPolicy.canRegisterForRemoteNotifications(
            isPaidRelease: NativePushConfig.isApnsBuildEnabled,
            isAuthenticated: isAuthenticated,
            isLocked: isLocked
        ) else {
            return
        }
        #if PAID_RELEASE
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
            guard authorized,
                  MacAPNsRegistrationPolicy.canRegisterForRemoteNotifications(
                      isPaidRelease: NativePushConfig.isApnsBuildEnabled,
                      isAuthenticated: self.isAuthenticated,
                      isLocked: self.isLocked
                  ) else {
                return
            }
            NSApplication.shared.registerForRemoteNotifications()
        }
        #endif
    }

    public func didRegisterForRemoteNotifications(deviceToken: Data) {
        #if PAID_RELEASE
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
        #else
        _ = deviceToken
        #endif
    }

    public func didFailToRegisterForRemoteNotifications(error: Error) {
        if NativePushConfig.isApnsBuildEnabled {
            lastRegistrationError = DiagnosticsSanitizer.sanitizeShortReason(error.localizedDescription)
        }
    }

    /// Updates authentication state from the web bridge or background polling.
    public func setAuthenticated(
        _ authenticated: Bool,
        for profile: ServerProfile?,
        fallbackCookieHeader: String? = nil
    ) {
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
        } else if let target = profile ?? activeProfile {
            let normalized = (try? ServerURLNormalizer.normalize(target.urlString)) ?? target.urlString
            let shouldDrop = wasAuthenticated || state.registeredServerURL == normalized
            isRegisteredWithServer = false
            if shouldDrop {
                enqueueUnregisterIfPossible(for: normalized, pruneServerID: false)
            }
            scheduleFlushPendingUnregisters(
                fallbackCookiesByURL: fallbackCookieHeader.map { [normalized: $0] } ?? [:]
            )
        } else {
            isRegisteredWithServer = false
            scheduleFlushPendingUnregisters()
        }
    }

    /// Keeps server-side `native_push_devices` aligned with `profile`, persisting and retrying
    /// any unregister request that fails when switching servers.
    public func syncRegistration(
        for profile: ServerProfile?,
        force: Bool = false,
        previousServerFallbackCookie: String? = nil
    ) {
        activeProfile = profile

        let previousURL = state.registeredServerURL
        let nextURL = profile.map { (try? ServerURLNormalizer.normalize($0.urlString)) ?? $0.urlString }
        var fallbackCookies: [String: String] = [:]

        if let previousURL, previousURL != nextURL {
            isRegisteredWithServer = false
            let tokenToDrop = state.registeredDeviceToken ?? deviceTokenHex
            if let tokenToDrop {
                state.enqueueUnregister(serverURL: previousURL, deviceToken: tokenToDrop)
                persistState()
                if let previousServerFallbackCookie {
                    fallbackCookies[previousURL] = previousServerFallbackCookie
                }
            }
        }

        scheduleFlushPendingUnregisters(fallbackCookiesByURL: fallbackCookies)

        guard let nextURL else {
            isRegisteredWithServer = false
            return
        }
        if isAuthenticated && !isLocked {
            requestAuthorizationAndRegister()
        }
        guard MacAPNsRegistrationPolicy.canSyncDeviceTokenToServer(
            isPaidRelease: NativePushConfig.isApnsBuildEnabled,
            isAuthenticated: isAuthenticated,
            isLocked: isLocked,
            hasActiveProfile: true,
            hasValidToken: deviceTokenHex.map(NativePushTokenEncoder.isValidHexToken) ?? false
        ), let token = deviceTokenHex else {
            return
        }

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

    /// Cleanly unregisters this Mac before a server profile is deleted or its origin changes.
    public func unregister(from profile: ServerProfile, fallbackCookieHeader: String? = nil) {
        let normalized = (try? ServerURLNormalizer.normalize(profile.urlString)) ?? profile.urlString
        deletedServerURLsPendingPrune.insert(normalized)
        if state.registeredServerURL == normalized {
            isRegisteredWithServer = false
        }
        enqueueUnregisterIfPossible(for: normalized, pruneServerID: true)
        scheduleFlushPendingUnregisters(
            fallbackCookiesByURL: fallbackCookieHeader.map { [normalized: $0] } ?? [:]
        )
    }

    /// Resolves a saved server's origin from an opaque APNs `serverId`.
    public func origin(forServerID serverID: String?, profiles: [ServerProfile]) -> Origin? {
        guard let serverID else { return nil }
        return NativePushServerMatcher.profile(
            forServerID: serverID,
            profiles: profiles,
            activeProfile: activeProfile,
            serverIDsByURL: state.serverIDsByURL
        )?.origin
    }

    /// Submits an explicit unlocked macOS notification Allow/Deny decision directly via
    /// `URLSession` ONLY to the server whose opaque `serverId` (or `expectedOrigin`) matches.
    ///
    /// Fails closed while App Lock is active (`isLocked == true`), never auto-approves,
    /// never posts to a mismatched/unverified server, and never treats HTTP 404 as
    /// `.alreadyResolved` unless server identity matched.
    public func submitApprovalDecision(
        target: ApprovalDecisionTarget,
        allow: Bool,
        expectedOrigin: Origin?,
        payloadServerID: String?,
        profiles: [ServerProfile],
        activeProfile overrideActiveProfile: ServerProfile?,
        isLocked: Bool
    ) async -> ApprovalActionResult {
        guard !isLocked else {
            return ApprovalActionResult(outcome: .needsReauth, targetOrigin: expectedOrigin)
        }

        var candidateProfiles = profiles
        let effectiveActive = overrideActiveProfile ?? activeProfile
        if let effectiveActive, !candidateProfiles.contains(where: { $0.id == effectiveActive.id }) {
            candidateProfiles.append(effectiveActive)
        }

        let match = NativePushServerMatcher.resolve(
            profiles: candidateProfiles,
            activeProfile: effectiveActive ?? candidateProfiles.first { $0.urlString == state.registeredServerURL },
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
        guard let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.isEmpty else {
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
                state.lastRegisteredAt = nil
            }
        }
        persistState()
    }

    private func scheduleFlushPendingUnregisters(fallbackCookiesByURL: [String: String] = [:]) {
        state.pruneExpiredPendingUnregisters()
        persistState()
        let pending = state.pendingUnregisters
        guard !pending.isEmpty else { return }
        for entry in pending {
            guard !inFlightUnregisters.contains(entry.dedupeKey) else { continue }
            inFlightUnregisters.insert(entry.dedupeKey)
            let fallbackCookie = fallbackCookiesByURL[entry.serverURLString]
            Task { @MainActor in
                defer { self.inFlightUnregisters.remove(entry.dedupeKey) }
                await self.attemptUnregister(entry, fallbackCookieHeader: fallbackCookie)
            }
        }
    }

    private func attemptUnregister(
        _ entry: PendingNativePushUnregister,
        fallbackCookieHeader: String?
    ) async {
        guard let baseURL = URL(string: entry.serverURLString) else { return }
        let cookieHeader: String?
        if let fetched = await cookieProvider.cookieHeader(for: baseURL), !fetched.isEmpty {
            cookieHeader = fetched
        } else if let fallbackCookieHeader, !fallbackCookieHeader.isEmpty {
            cookieHeader = fallbackCookieHeader
        } else {
            cookieHeader = nil
        }
        guard let cookieHeader else {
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
            // Transient network failure: retain entry in Keychain and retry later.
        }
    }

    private func performRegister(baseURLString: String, deviceToken: String) async {
        guard MacAPNsRegistrationPolicy.canSyncDeviceTokenToServer(
            isPaidRelease: NativePushConfig.isApnsBuildEnabled,
            isAuthenticated: isAuthenticated,
            isLocked: isLocked,
            hasActiveProfile: true,
            hasValidToken: NativePushTokenEncoder.isValidHexToken(deviceToken)
        ) else {
            return
        }
        guard let baseURL = URL(string: baseURLString),
              let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.isEmpty else {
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
            // Retried automatically on next activation/reconnect.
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

    private func persistState() {
        if let encoded = try? JSONEncoder().encode(state) {
            persistence.save(encoded)
        }
    }

    // MARK: - Keychain storage for opaque APNs hex token

    private static func loadTokenFromKeychain() -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: MacPaidPushIdentifiers.keychainService,
            kSecAttrAccount as String: MacPaidPushIdentifiers.tokenAccount,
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
            kSecAttrService as String: MacPaidPushIdentifiers.keychainService,
            kSecAttrAccount as String: MacPaidPushIdentifiers.tokenAccount,
        ]
        SecItemDelete(baseQuery as CFDictionary)
        var addQuery = baseQuery
        addQuery[kSecValueData as String] = data
        addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        _ = SecItemAdd(addQuery as CFDictionary, nil)
    }
}

/// Coordinates macOS `UNUserNotificationCenter` categories (`APPROVAL_CATEGORY` &
/// `APPROVAL_OPEN_CATEGORY`), local fallback notifications from `WKWebView`, and
/// explicit user-action routing for both local and remote APNs pushes (PA-429).
///
/// Security & approval invariants:
/// - Never auto-approves: Allow/Deny only run when explicitly clicked by the user,
///   App Lock is unlocked (`isLocked == false`), and an actionable `approvalId` is present.
/// - Fails closed while App Lock is active: defers route in `DeferredUnlockBuffer` and
///   activates PocketAgent to prompt Touch ID / password unlock first.
/// - Never logs raw notification payloads, tokens, or user content.
@MainActor
final class MacLocalNotificationManager: NSObject {
    static let shared = MacLocalNotificationManager()

    private nonisolated static let urlKey = "url"
    private nonisolated static let originKey = "origin"
    private nonisolated static let tagKey = "tag"
    private nonisolated static let kindKey = "kind"

    weak var appState: MacAppState?
    var onOpenRoute: ((String) -> Void)?
    private var configured = false

    func configure() {
        guard !configured else { return }
        configured = true
        let center = UNUserNotificationCenter.current()
        center.delegate = self

        let categories = Set(ApprovalCategorySpec.allCategories.map { categorySpec in
            let actions = categorySpec.actions.map { spec -> UNNotificationAction in
                var options: UNNotificationActionOptions = []
                if spec.authenticationRequired { options.insert(.authenticationRequired) }
                if spec.destructive { options.insert(.destructive) }
                if spec.foreground { options.insert(.foreground) }
                return UNNotificationAction(
                    identifier: spec.identifier,
                    title: spec.title,
                    options: options
                )
            }
            return UNNotificationCategory(
                identifier: categorySpec.identifier,
                actions: actions,
                intentIdentifiers: [],
                options: []
            )
        })
        center.setNotificationCategories(categories)
    }

    func post(_ payload: NativeNotificationPayload, serverOrigin: Origin? = nil) {
        configure()
        let title = payload.title
        let body = payload.body
        let url = payload.url
        let tag = payload.tag
        let kind = payload.kind
        let originSerialized = serverOrigin?.serialized
        let identifier = tag ?? UUID().uuidString

        Task { @MainActor in
            let center = UNUserNotificationCenter.current()
            let settings = await center.notificationSettings()
            let granted: Bool
            switch settings.authorizationStatus {
            case .authorized, .provisional, .ephemeral:
                granted = true
            case .notDetermined:
                granted = (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) ?? false
            case .denied:
                granted = false
            @unknown default:
                granted = false
            }
            guard granted else { return }

            let content = UNMutableNotificationContent()
            content.title = title
            content.body = body
            content.sound = .default
            var info: [String: String] = [
                Self.urlKey: url,
                Self.tagKey: tag ?? "",
                Self.kindKey: kind.rawValue,
            ]
            if let originSerialized {
                info[Self.originKey] = originSerialized
            }
            content.userInfo = info
            if let categoryID = ApprovalCategorySpec.categoryIdentifier(
                for: kind,
                hasApprovalID: false
            ) {
                content.categoryIdentifier = categoryID
            }
            if kind == .approval {
                content.interruptionLevel = .timeSensitive
            }

            let request = UNNotificationRequest(identifier: identifier, content: content, trigger: nil)
            try? await center.add(request)
        }
    }

    fileprivate func postFallbackNoticeIfInactive(
        title: String,
        body: String,
        hashRoute: String,
        hostID: String?,
        origin: Origin?,
        serverID: String?,
        tag: String?
    ) async {
        guard !NSApp.isActive else { return }
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        content.categoryIdentifier = ApprovalCategorySpec.openOnlyCategoryIdentifier
        var info: [String: String] = [
            Self.urlKey: hashRoute,
            Self.kindKey: NativeNotificationKind.approval.rawValue,
        ]
        if let origin { info[Self.originKey] = origin.serialized }
        if let serverID { info["serverId"] = serverID }
        if let tag { info[Self.tagKey] = tag }
        if let hostID { info["hostId"] = hostID }
        content.userInfo = info
        let request = UNNotificationRequest(
            identifier: "approval-fallback-\(tag ?? UUID().uuidString)",
            content: content,
            trigger: nil
        )
        try? await UNUserNotificationCenter.current().add(request)
    }

    fileprivate func handleNotificationResponse(
        actionID: String,
        payload: NotificationRoutingPayload,
        deliveredIdentifier: String
    ) async {
        guard let appState else {
            if let route = payload.resolveHashRoute(allowedOrigin: payload.origin), !route.isEmpty {
                onOpenRoute?(route)
            }
            return
        }

        let resolution = MacNotificationActionPolicy.resolve(
            actionIdentifier: actionID,
            payload: payload,
            isLocked: appState.isLocked
        )

        switch resolution {
        case .ignore:
            return

        case .deferMainWindowForUnlock:
            appState.openMainWindow()

        case .deferInboxForUnlock(let hostID, _, _):
            _ = appState.deferredUnlockBuffer.enqueue(
                .deepLink(.quickAction(.openInbox, hostID: hostID)),
                isLocked: true
            )
            appState.openMainWindow()

        case .deferForUnlock(let hashRoute, let hostID, _, _):
            _ = appState.deferredUnlockBuffer.enqueue(
                .deepLink(.openRoute(rawRoute: hashRoute, hostID: hostID)),
                isLocked: true
            )
            appState.openMainWindow()

        case .openMainWindow:
            appState.openMainWindow()

        case .openInbox(_, let serverID, let origin):
            switchServerIfMatched(origin: origin, serverID: serverID, appState: appState)
            appState.openAttentionInboxInWindow(section: .approvals)

        case .openRoute(let hashRoute, _, let serverID, let origin):
            let matchedProfile = switchServerIfMatched(origin: origin, serverID: serverID, appState: appState)
            appState.openRouteInWindow(hashRoute, preferNewWindow: false, forProfile: matchedProfile)

        case .submitApprovalDecision(let target, let allow, let fallbackRoute, let hostID, let serverID, let origin):
            // Double-check App Lock right before dispatching (fail-closed).
            guard !appState.isLocked else {
                _ = appState.deferredUnlockBuffer.enqueue(
                    .deepLink(.openRoute(rawRoute: fallbackRoute, hostID: hostID)),
                    isLocked: true
                )
                appState.openMainWindow()
                return
            }

            let result = await appState.remotePushManager.submitApprovalDecision(
                target: target,
                allow: allow,
                expectedOrigin: origin,
                payloadServerID: serverID,
                profiles: appState.serverStore.profiles,
                activeProfile: appState.serverStore.activeProfile,
                isLocked: appState.isLocked
            )

            if result.outcome.shouldDismissDeliveredNotification {
                UNUserNotificationCenter.current().removeDeliveredNotifications(
                    withIdentifiers: [deliveredIdentifier]
                )
                if let matched = resolveProfile(
                    origin: result.targetOrigin ?? origin,
                    serverID: serverID,
                    appState: appState
                ) ?? appState.serverStore.activeProfile {
                    let approvalID: String
                    switch target {
                    case .session(_, let id, _), .planner(_, let id, _):
                        approvalID = id
                    }
                    NotificationCenter.default.post(
                        name: .pocketAgentMacAttentionAction,
                        object: MacScopedAttentionAction(
                            profileID: matched.id,
                            payload: AttentionInboxWebEventPayload(kind: .approvalResolved, approvalId: approvalID)
                        )
                    )
                }
                await appState.refreshAll()
                return
            }

            let targetOrigin = result.targetOrigin ?? origin
            let matchedProfile = switchServerIfMatched(
                origin: targetOrigin,
                serverID: serverID,
                appState: appState
            )
            if NSApp.isActive {
                appState.openRouteInWindow(fallbackRoute, preferNewWindow: false, forProfile: matchedProfile)
            } else {
                let notice = MacNotificationActionPolicy.genericFallbackNotice(for: result.outcome)
                await postFallbackNoticeIfInactive(
                    title: notice.title,
                    body: notice.body,
                    hashRoute: fallbackRoute,
                    hostID: hostID,
                    origin: targetOrigin,
                    serverID: serverID,
                    tag: payload.tag
                )
            }
        }
    }

    private func resolveProfile(
        origin: Origin?,
        serverID: String?,
        appState: MacAppState
    ) -> ServerProfile? {
        let profiles = appState.serverStore.profiles
        if let origin, let byOrigin = profiles.first(where: { $0.origin == origin }) {
            return byOrigin
        }
        if let resolvedOrigin = appState.remotePushManager.origin(forServerID: serverID, profiles: profiles),
           let byServerID = profiles.first(where: { $0.origin == resolvedOrigin }) {
            return byServerID
        }
        return nil
    }

    @discardableResult
    private func switchServerIfMatched(
        origin: Origin?,
        serverID: String?,
        appState: MacAppState
    ) -> ServerProfile? {
        guard let matched = resolveProfile(origin: origin, serverID: serverID, appState: appState) else {
            return appState.serverStore.activeProfile
        }
        if matched.id != appState.serverStore.activeProfileID, !appState.isLocked {
            appState.selectServer(id: matched.id)
        }
        return matched
    }
}

extension MacLocalNotificationManager: UNUserNotificationCenterDelegate {
    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        _ = center
        _ = notification
        return [.banner, .sound, .list]
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let actionID = response.actionIdentifier
        guard actionID != UNNotificationDismissActionIdentifier else { return }

        // Extract strictly Sendable string fields before hopping to MainActor.
        let payload = NotificationRoutingPayload(userInfo: response.notification.request.content.userInfo)
        let deliveredIdentifier = response.notification.request.identifier

        await MacLocalNotificationManager.shared.handleNotificationResponse(
            actionID: actionID,
            payload: payload,
            deliveredIdentifier: deliveredIdentifier
        )
    }
}
#endif
