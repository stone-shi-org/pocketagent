import Foundation
import PocketAgentCore
#if canImport(Security)
import Security
#endif

/// macOS-aware Keychain store for mirrored PocketAgent session cookies (`pocketagent_sid` /
/// `pocketagent_hub_sid`) using `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` (PA-427):
/// - On `FreeDev` / `FreeRelease` (`PocketAgentMac`, zero paid entitlements), `accessGroup`
///   is `nil` and queries stay on the app-private Keychain without `kSecAttrAccessGroup`
///   or `kSecUseDataProtectionKeychain` (avoiding `errSecMissingEntitlement` on ad-hoc builds).
/// - On `PaidRelease` (`PocketAgentMacPaid` with `MacApp/Info-PaidRelease.plist` expanding
///   `PocketAgentAppIdentifierPrefix` and `MacApp/PocketAgentMac-PaidRelease.entitlements`),
///   queries target the shared Keychain access group `$(AppIdentifierPrefix)com.shifamily.pocketagent.shared`
///   via macOS's Data Protection Keychain (`kSecUseDataProtectionKeychain = true`) so future
///   macOS extensions (Widgets / Share Extension) can share session cookies cleanly.
///
/// Intentionally imports only `Foundation`, `PocketAgentCore`, and `Security` (no AppKit/WebKit)
/// so macOS extensions can compile this file directly. Session cookies are never written to
/// `UserDefaults`, the App Group filesystem, or logs.
public struct MacSharedSessionKeychain: SessionCookieProvider, Sendable {
    public static let shared = MacSharedSessionKeychain()

    private let isEnabled: Bool
    private let accessGroup: String?

    public init(
        isEnabled: Bool = true,
        accessGroup: String? = AppGroupConfig.resolveKeychainAccessGroup()
    ) {
        self.isEnabled = isEnabled
        self.accessGroup = accessGroup
    }

    public var isUsingSharedAccessGroup: Bool {
        isEnabled && accessGroup != nil
    }

    public func cookieHeader(for url: URL) async -> String? {
        guard let origin = Origin(url: url),
              let record = load(for: origin),
              !record.isExpired() else {
            return nil
        }
        return record.cookieHeader
    }

    public func load(for origin: Origin) -> SharedSessionCookieRecord? {
        guard isEnabled else { return nil }
        #if canImport(Security)
        let spec = SharedKeychainQuerySpec(
            originSerialized: origin.serialized,
            accessGroup: accessGroup
        )
        var query = baseQuery(for: spec)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess,
              let data = item as? Data,
              let record = try? JSONDecoder().decode(SharedSessionCookieRecord.self, from: data) else {
            return nil
        }
        return record
        #else
        return nil
        #endif
    }

    public func save(
        cookieHeader: String,
        for origin: Origin,
        expiresAt: Date? = nil,
        now: Date = Date()
    ) {
        guard isEnabled else { return }
        let trimmed = cookieHeader.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            delete(for: origin)
            return
        }
        #if canImport(Security)
        let record = SharedSessionCookieRecord(
            origin: origin.serialized,
            cookieHeader: trimmed,
            expiresAtEpochSec: expiresAt.map { Int($0.timeIntervalSince1970) },
            updatedAtEpochSec: Int(now.timeIntervalSince1970)
        )
        guard let data = try? JSONEncoder().encode(record) else { return }
        let spec = SharedKeychainQuerySpec(
            originSerialized: origin.serialized,
            accessGroup: accessGroup
        )
        let deleteQuery = baseQuery(for: spec)
        SecItemDelete(deleteQuery as CFDictionary)
        var addQuery = deleteQuery
        addQuery[kSecValueData as String] = data
        addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        _ = SecItemAdd(addQuery as CFDictionary, nil)
        #endif
    }

    public func delete(for origin: Origin) {
        guard isEnabled else { return }
        #if canImport(Security)
        let spec = SharedKeychainQuerySpec(
            originSerialized: origin.serialized,
            accessGroup: accessGroup
        )
        SecItemDelete(baseQuery(for: spec) as CFDictionary)
        #endif
    }

    public func deleteAll() {
        guard isEnabled else { return }
        #if canImport(Security)
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: AppGroupConfig.sharedSessionKeychainService,
        ]
        if let accessGroup {
            query[kSecAttrAccessGroup as String] = accessGroup
            #if os(macOS)
            query[kSecUseDataProtectionKeychain as String] = true
            #endif
        }
        SecItemDelete(query as CFDictionary)
        #endif
    }

    #if canImport(Security)
    private func baseQuery(for spec: SharedKeychainQuerySpec) -> [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: spec.service,
            kSecAttrAccount as String: spec.account,
        ]
        if let accessGroup = spec.accessGroup {
            query[kSecAttrAccessGroup as String] = accessGroup
            #if os(macOS)
            if spec.usesDataProtectionKeychainOnMacOS {
                query[kSecUseDataProtectionKeychain as String] = true
            }
            #endif
        }
        return query
    }
    #endif
}
