import Foundation
#if canImport(CryptoKit)
import CryptoKit
#endif
#if canImport(Security)
import Security
#endif

/// Errors thrown while importing a `.p12` / `.pfx` client certificate for mTLS.
public enum MTLSImportError: Error, Equatable, LocalizedError, Sendable {
    case emptyData
    case fileTooLarge(maxBytes: Int)
    case invalidOrigin
    case httpsRequired
    case incorrectPassphrase
    case invalidPKCS12(status: Int32)
    case noIdentityInArchive
    case keychainFailure(status: Int32)
    case unsupportedPlatform

    public var errorDescription: String? {
        switch self {
        case .emptyData:
            return "The selected certificate file is empty."
        case .fileTooLarge(let maxBytes):
            let kb = maxBytes / 1024
            return "Certificate file exceeds the \(kb) KB limit."
        case .invalidOrigin:
            return "Enter a valid server URL before importing a client certificate."
        case .httpsRequired:
            return "mTLS client certificates require an https:// server URL."
        case .incorrectPassphrase:
            return "Incorrect passphrase for this .p12 / .pfx certificate."
        case .invalidPKCS12(let status):
            return "Could not decode the PKCS#12 certificate archive (OSStatus \(status))."
        case .noIdentityInArchive:
            return "The selected .p12 / .pfx file does not contain a client certificate and private key."
        case .keychainFailure(let status):
            return "Could not store the client certificate in the device Keychain (OSStatus \(status))."
        case .unsupportedPlatform:
            return "Client certificate Keychain storage is not available on this platform."
        }
    }
}

/// Device-only Keychain store for per-server mTLS client identities (`.p12` / `.pfx`).
///
/// Security & privacy invariants:
/// - Stores `SecIdentity` strictly in the device Keychain with
///   `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` and
///   `kSecAttrSynchronizable = kCFBooleanFalse` (NEVER synced to iCloud).
/// - Passphrase bytes are zeroed immediately in a `defer` block after `SecPKCS12Import`.
/// - Raw `.p12`/`.pfx` bytes, private keys, and passphrases are NEVER persisted to disk,
///   `UserDefaults`, App Group files, iCloud, or logs, and identities are never exported.
/// - Bound strictly to exact `(profileID, Origin)` and deleted immediately when the
///   server profile is removed, revoked, or edited to a different origin.
public final class ClientIdentityStore: MTLSClientCredentialProvider, @unchecked Sendable {
    public static let shared = ClientIdentityStore()

    /// Conservative upper bound for a `.p12` / `.pfx` client-certificate bundle.
    public static let maxPKCS12Bytes = 512 * 1024

    private let accessGroup: String?
    private let lock = NSLock()

    public init(accessGroup: String? = AppGroupConfig.resolveKeychainAccessGroup()) {
        self.accessGroup = accessGroup
    }

    // MARK: - Keychain Record Model (Non-Secret Metadata + Opaque Persistent Ref)

    private struct StoredIdentityRecord: Codable, Equatable, Sendable {
        let metadata: MTLSClientIdentityMetadata
        let identityLabel: String
        let persistentRef: Data?
        let intermediateCertDERs: [Data]
        /// Full 64-character lowercase SHA-256 hex digest of the leaf certificate DER
        /// (optional for backward compatibility with records stored before rework).
        let leafCertSHA256Hex: String?

        var effectiveFingerprint: String {
            if let hex = leafCertSHA256Hex, !hex.isEmpty {
                return hex.lowercased()
            }
            return metadata.sha256FingerprintPrefix.lowercased()
        }

        var lifecycleReference: MTLSStoredIdentityReference {
            MTLSStoredIdentityReference(
                profileID: metadata.profileID,
                persistentRef: persistentRef,
                identityLabel: identityLabel,
                certificateFingerprint: effectiveFingerprint
            )
        }
    }

    // MARK: - Import

    /// Imports a `.p12` / `.pfx` client identity into the device-only Keychain bound
    /// strictly to `(profileID, origin)`.
    ///
    /// Always zeros `passphraseBytes` before returning or throwing.
    @discardableResult
    public func importPKCS12(
        data: Data,
        passphraseBytes: inout [UInt8],
        forProfileID profileID: UUID,
        origin: Origin,
        now: Date = Date()
    ) throws -> MTLSClientIdentityMetadata {
        defer { MTLSPassphraseZeroizer.zeroize(&passphraseBytes) }

        guard !data.isEmpty else {
            throw MTLSImportError.emptyData
        }
        guard data.count <= Self.maxPKCS12Bytes else {
            throw MTLSImportError.fileTooLarge(maxBytes: Self.maxPKCS12Bytes)
        }
        guard origin.scheme == "https" else {
            throw MTLSImportError.httpsRequired
        }

        #if canImport(Security)
        let passphraseString = String(decoding: passphraseBytes, as: UTF8.self)
        let options: [String: Any] = [
            kSecImportExportPassphrase as String: passphraseString,
        ]
        var rawItems: CFArray?
        let importStatus = SecPKCS12Import(data as CFData, options as CFDictionary, &rawItems)
        if importStatus == errSecAuthFailed {
            throw MTLSImportError.incorrectPassphrase
        }
        guard importStatus == errSecSuccess else {
            throw MTLSImportError.invalidPKCS12(status: importStatus)
        }

        guard let itemArray = rawItems as? [[String: Any]] else {
            throw MTLSImportError.noIdentityInArchive
        }

        var matchedIdentity: SecIdentity?
        var matchedChain: [SecCertificate] = []
        for entry in itemArray {
            if let identityRef = entry[kSecImportItemIdentity as String] {
                let cfRef = identityRef as CFTypeRef
                guard CFGetTypeID(cfRef) == SecIdentityGetTypeID() else { continue }
                let identity = cfRef as! SecIdentity
                matchedIdentity = identity
                if let chain = entry[kSecImportItemCertChain as String] as? [SecCertificate] {
                    matchedChain = chain
                }
                break
            }
        }

        guard let identity = matchedIdentity else {
            throw MTLSImportError.noIdentityInArchive
        }

        var leafCertRef: SecCertificate?
        let copyCertStatus = SecIdentityCopyCertificate(identity, &leafCertRef)
        guard copyCertStatus == errSecSuccess, let leafCert = leafCertRef else {
            throw MTLSImportError.noIdentityInArchive
        }

        let leafDER = SecCertificateCopyData(leafCert) as Data
        let commonName = Self.sanitizedSubjectSummary(for: leafCert)
        let fingerprintPrefix = Self.sha256FingerprintPrefix(of: leafDER)
        let fullFingerprintHex = Self.sha256FullHex(of: leafDER)

        // Retain intermediate CA certificates (excluding the leaf cert itself) as DER
        // so `URLCredential(identity:certificates:persistence:)` sends the full chain.
        let intermediateDERs: [Data] = matchedChain.compactMap { cert in
            let der = SecCertificateCopyData(cert) as Data
            return der == leafDER ? nil : der
        }

        let spec = MTLSKeychainQuerySpec(
            profileID: profileID,
            origin: origin,
            accessGroup: accessGroup
        )

        lock.lock()
        defer { lock.unlock() }

        // Remove any prior identity record bound to this profile before writing the
        // replacement. Reference counting ensures any other profile sharing the old
        // certificate keeps its Keychain SecIdentity intact.
        removeIdentityLocked(forProfileID: profileID)

        let remainingRecords = loadAllRecordsLocked()
        let storedItem = try storeSecIdentityLocked(
            identity,
            leafFingerprint: fullFingerprintHex,
            spec: spec,
            otherRecords: remainingRecords
        )

        let metadata = MTLSClientIdentityMetadata(
            profileID: profileID,
            originSerialized: origin.serialized,
            commonName: commonName,
            sha256FingerprintPrefix: fingerprintPrefix,
            importedAtEpochSec: Int(now.timeIntervalSince1970)
        )
        let record = StoredIdentityRecord(
            metadata: metadata,
            identityLabel: storedItem.identityLabel,
            persistentRef: storedItem.persistentRef,
            intermediateCertDERs: intermediateDERs,
            leafCertSHA256Hex: fullFingerprintHex
        )
        try saveRecordLocked(record, spec: spec)
        return metadata
        #else
        throw MTLSImportError.unsupportedPlatform
        #endif
    }

    /// Convenience wrapper that copies `passphrase` into a mutable UTF-8 byte array
    /// and zeros that buffer immediately on exit.
    @discardableResult
    public func importPKCS12(
        data: Data,
        passphrase: String,
        forProfileID profileID: UUID,
        origin: Origin,
        now: Date = Date()
    ) throws -> MTLSClientIdentityMetadata {
        try MTLSPassphraseZeroizer.withZeroizedUTF8(passphrase) { bytes in
            try importPKCS12(
                data: data,
                passphraseBytes: &bytes,
                forProfileID: profileID,
                origin: origin,
                now: now
            )
        }
    }

    // MARK: - Lookup

    public func metadata(forProfileID profileID: UUID) -> MTLSClientIdentityMetadata? {
        #if canImport(Security)
        lock.lock()
        defer { lock.unlock() }
        return loadRecordLocked(forProfileID: profileID)?.metadata
        #else
        return nil
        #endif
    }

    public func metadata(forOrigin origin: Origin) -> MTLSClientIdentityMetadata? {
        guard origin.scheme == "https" else { return nil }
        #if canImport(Security)
        lock.lock()
        defer { lock.unlock() }
        return loadRecordLocked(matchingOrigin: origin)?.metadata
        #else
        return nil
        #endif
    }

    public func hasIdentity(forOrigin origin: Origin) -> Bool {
        guard origin.scheme == "https" else { return false }
        #if canImport(Security)
        lock.lock()
        defer { lock.unlock() }
        guard let record = loadRecordLocked(matchingOrigin: origin) else {
            return false
        }
        return resolveSecIdentityLocked(for: record) != nil
        #else
        return false
        #endif
    }

    public func credentialBox(forOrigin origin: Origin) -> MTLSURLCredentialBox? {
        guard origin.scheme == "https" else { return nil }
        #if canImport(Security)
        lock.lock()
        defer { lock.unlock() }
        guard let record = loadRecordLocked(matchingOrigin: origin),
              record.metadata.origin == origin,
              let identity = resolveSecIdentityLocked(for: record) else {
            return nil
        }
        let intermediates: [SecCertificate] = record.intermediateCertDERs.compactMap {
            SecCertificateCreateWithData(nil, $0 as CFData)
        }
        let credential = URLCredential(
            identity: identity,
            certificates: intermediates.isEmpty ? nil : intermediates,
            persistence: .forSession
        )
        return MTLSURLCredentialBox(credential)
        #else
        return nil
        #endif
    }

    // MARK: - Removal & Lifecycle Cleanup

    public func removeIdentity(forProfileID profileID: UUID) {
        #if canImport(Security)
        lock.lock()
        defer { lock.unlock() }
        removeIdentityLocked(forProfileID: profileID)
        #endif
    }

    public func removeIdentity(forOrigin origin: Origin) {
        #if canImport(Security)
        lock.lock()
        defer { lock.unlock() }
        let matching = loadAllRecordsLocked().filter { $0.metadata.origin == origin }
        for record in matching {
            removeIdentityLocked(forProfileID: record.metadata.profileID)
        }
        #endif
    }

    public func removeAllIdentities() {
        #if canImport(Security)
        lock.lock()
        defer { lock.unlock() }
        let all = loadAllRecordsLocked()
        for record in all {
            deleteSecIdentityLocked(record: record)
        }
        var metaQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: MTLSKeychainQuerySpec.metadataService,
        ]
        if let accessGroup {
            metaQuery[kSecAttrAccessGroup as String] = accessGroup
        }
        SecItemDelete(metaQuery as CFDictionary)
        #endif
    }

    /// Immediately revokes and deletes the Keychain identity associated with a removed server.
    public func handleServerDeleted(_ profile: ServerProfile) {
        removeIdentity(forProfileID: profile.id)
    }

    /// If a server profile's URL changes to a different origin, revoke any stored mTLS
    /// identity whose bound origin does not match `newOrigin` (or if `newOrigin` is not
    /// HTTPS). Preserves a replacement identity that was already imported for `newOrigin`
    /// during the edit flow before tapping Save.
    public func handleServerOriginChanged(
        profileID: UUID,
        oldOrigin: Origin?,
        newOrigin: Origin?
    ) {
        #if canImport(Security)
        lock.lock()
        defer { lock.unlock() }
        guard let existing = loadRecordLocked(forProfileID: profileID) else {
            return
        }
        guard MTLSIdentityLifecyclePolicy.shouldRevokeStoredIdentity(
            storedOrigin: existing.metadata.origin,
            newOrigin: newOrigin
        ) else {
            return
        }
        removeIdentityLocked(forProfileID: profileID)
        #endif
    }

    // MARK: - Helpers

    /// Pure Foundation formatter for SHA-256 certificate fingerprint prefixes (`a1b2:c3d4:e5f6:0718`).
    public static func sha256FingerprintPrefix(of data: Data) -> String {
        #if canImport(CryptoKit)
        let digest = SHA256.hash(data: data)
        let hexPairs = digest.prefix(8).map { String(format: "%02x", $0) }
        return stride(from: 0, to: hexPairs.count, by: 2)
            .map { hexPairs[$0] + hexPairs[$0 + 1] }
            .joined(separator: ":")
        #else
        var hash: UInt64 = 14_695_981_039_346_656_037
        for byte in data {
            hash ^= UInt64(byte)
            hash &*= 1_099_511_628_211
        }
        return String(format: "%016llx", hash)
        #endif
    }

    /// Full lowercase SHA-256 hex digest of a DER certificate for exact shared-identity
    /// reference counting across server profiles.
    public static func sha256FullHex(of data: Data) -> String {
        #if canImport(CryptoKit)
        return SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
        #else
        return sha256FingerprintPrefix(of: data)
        #endif
    }

    #if canImport(Security)
    private static func sanitizedSubjectSummary(for cert: SecCertificate) -> String {
        let raw = (SecCertificateCopySubjectSummary(cert) as String?) ?? ""
        let trimmed = raw
            .unicodeScalars
            .filter { !CharacterSet.controlCharacters.contains($0) }
            .map(String.init)
            .joined()
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            return "Client Certificate"
        }
        return String(trimmed.prefix(80))
    }

    private func storeSecIdentityLocked(
        _ identity: SecIdentity,
        leafFingerprint: String,
        spec: MTLSKeychainQuerySpec,
        otherRecords: [StoredIdentityRecord]
    ) throws -> (persistentRef: Data?, identityLabel: String) {
        let labelInUseByOtherProfile = otherRecords.contains {
            $0.metadata.profileID != spec.profileID && $0.identityLabel == spec.identityLabel
        }
        if !labelInUseByOtherProfile {
            // Delete any orphaned identity carrying only this profile's label before inserting.
            var deleteByLabel: [String: Any] = [
                kSecClass as String: kSecClassIdentity,
                kSecAttrLabel as String: spec.identityLabel,
                kSecAttrSynchronizable as String: false,
            ]
            if let accessGroup = spec.accessGroup {
                deleteByLabel[kSecAttrAccessGroup as String] = accessGroup
            }
            SecItemDelete(deleteByLabel as CFDictionary)
        }

        var addQuery: [String: Any] = [
            kSecValueRef as String: identity,
            kSecAttrLabel as String: spec.identityLabel,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            kSecAttrSynchronizable as String: false,
            kSecReturnPersistentRef as String: true,
        ]
        if let accessGroup = spec.accessGroup {
            addQuery[kSecAttrAccessGroup as String] = accessGroup
        }

        var resultRef: CFTypeRef?
        var status = SecItemAdd(addQuery as CFDictionary, &resultRef)
        if status == errSecDuplicateItem {
            // The exact same key+cert already exists in Keychain (either re-importing for
            // the same profile or sharing a corporate client cert across two server profiles).
            // Never delete or clobber the Keychain label if another profile references it.
            var matchQuery: [String: Any] = [
                kSecValueRef as String: identity,
                kSecAttrSynchronizable as String: false,
                kSecReturnPersistentRef as String: true,
                kSecMatchLimit as String: kSecMatchLimitOne,
            ]
            if let accessGroup = spec.accessGroup {
                matchQuery[kSecAttrAccessGroup as String] = accessGroup
            }
            var existingRef: CFTypeRef?
            let matchStatus = SecItemCopyMatching(matchQuery as CFDictionary, &existingRef)
            if matchStatus == errSecSuccess {
                let refData = existingRef as? Data
                let sharedOwner = otherRecords.first { other in
                    guard other.metadata.profileID != spec.profileID else { return false }
                    if let refData, let otherRef = other.persistentRef, refData == otherRef {
                        return true
                    }
                    return other.effectiveFingerprint == leafFingerprint.lowercased()
                }
                let resolvedLabel = sharedOwner?.identityLabel ?? spec.identityLabel
                var updateSearch: [String: Any] = [
                    kSecValueRef as String: identity,
                    kSecAttrSynchronizable as String: false,
                ]
                if let accessGroup = spec.accessGroup {
                    updateSearch[kSecAttrAccessGroup as String] = accessGroup
                }
                var updateAttrs: [String: Any] = [
                    kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
                ]
                if sharedOwner == nil {
                    updateAttrs[kSecAttrLabel as String] = resolvedLabel
                }
                _ = SecItemUpdate(updateSearch as CFDictionary, updateAttrs as CFDictionary)
                return (refData, resolvedLabel)
            }
            // Fallback only if no other profile references this certificate.
            let referencedByOther = otherRecords.contains {
                $0.metadata.profileID != spec.profileID
                    && $0.effectiveFingerprint == leafFingerprint.lowercased()
            }
            guard !referencedByOther else {
                throw MTLSImportError.keychainFailure(status: matchStatus)
            }
            var deleteRefQuery: [String: Any] = [
                kSecValueRef as String: identity,
                kSecAttrSynchronizable as String: false,
            ]
            if let accessGroup = spec.accessGroup {
                deleteRefQuery[kSecAttrAccessGroup as String] = accessGroup
            }
            SecItemDelete(deleteRefQuery as CFDictionary)
            status = SecItemAdd(addQuery as CFDictionary, &resultRef)
        }

        guard status == errSecSuccess else {
            throw MTLSImportError.keychainFailure(status: status)
        }
        return (resultRef as? Data, spec.identityLabel)
    }

    private func resolveSecIdentityLocked(for record: StoredIdentityRecord) -> SecIdentity? {
        if let persistentRef = record.persistentRef {
            var refQuery: [String: Any] = [
                kSecValuePersistentRef as String: persistentRef,
                kSecReturnRef as String: true,
                kSecMatchLimit as String: kSecMatchLimitOne,
            ]
            if let accessGroup {
                refQuery[kSecAttrAccessGroup as String] = accessGroup
            }
            var item: CFTypeRef?
            if SecItemCopyMatching(refQuery as CFDictionary, &item) == errSecSuccess,
               let item,
               CFGetTypeID(item) == SecIdentityGetTypeID() {
                return (item as! SecIdentity)
            }
        }

        var labelQuery: [String: Any] = [
            kSecClass as String: kSecClassIdentity,
            kSecAttrLabel as String: record.identityLabel,
            kSecAttrSynchronizable as String: false,
            kSecReturnRef as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        if let accessGroup {
            labelQuery[kSecAttrAccessGroup as String] = accessGroup
        }
        var item: CFTypeRef?
        if SecItemCopyMatching(labelQuery as CFDictionary, &item) == errSecSuccess,
           let item,
           CFGetTypeID(item) == SecIdentityGetTypeID() {
            return (item as! SecIdentity)
        }
        return nil
    }

    private func deleteSecIdentityLocked(record: StoredIdentityRecord) {
        if let persistentRef = record.persistentRef {
            var deleteByRef: [String: Any] = [
                kSecValuePersistentRef as String: persistentRef,
            ]
            if let accessGroup {
                deleteByRef[kSecAttrAccessGroup as String] = accessGroup
            }
            SecItemDelete(deleteByRef as CFDictionary)
        }
        var deleteByLabel: [String: Any] = [
            kSecClass as String: kSecClassIdentity,
            kSecAttrLabel as String: record.identityLabel,
            kSecAttrSynchronizable as String: false,
        ]
        if let accessGroup {
            deleteByLabel[kSecAttrAccessGroup as String] = accessGroup
        }
        SecItemDelete(deleteByLabel as CFDictionary)
    }

    private func removeIdentityLocked(forProfileID profileID: UUID) {
        let allRecords = loadAllRecordsLocked()
        let existing = allRecords.first { $0.metadata.profileID == profileID }

        var metaQuery = metadataBaseQuery(account: profileID.uuidString.lowercased())
        metaQuery[kSecAttrSynchronizable as String] = false
        SecItemDelete(metaQuery as CFDictionary)

        if let existing {
            let shouldDeleteKeychainItem = MTLSIdentityLifecyclePolicy.shouldDeleteKeychainIdentity(
                removing: existing.lifecycleReference,
                allRecords: allRecords.map(\.lifecycleReference)
            )
            if shouldDeleteKeychainItem {
                deleteSecIdentityLocked(record: existing)
            }
        }
    }

    private func saveRecordLocked(
        _ record: StoredIdentityRecord,
        spec: MTLSKeychainQuerySpec
    ) throws {
        guard let encoded = try? JSONEncoder().encode(record) else {
            throw MTLSImportError.keychainFailure(status: errSecParam)
        }
        var deleteQuery = metadataBaseQuery(account: spec.metadataAccount)
        deleteQuery[kSecAttrSynchronizable as String] = false
        SecItemDelete(deleteQuery as CFDictionary)

        var addQuery = deleteQuery
        addQuery[kSecValueData as String] = encoded
        addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(addQuery as CFDictionary, nil)
        guard status == errSecSuccess else {
            throw MTLSImportError.keychainFailure(status: status)
        }
    }

    private func loadRecordLocked(forProfileID profileID: UUID) -> StoredIdentityRecord? {
        var query = metadataBaseQuery(account: profileID.uuidString.lowercased())
        query[kSecAttrSynchronizable as String] = false
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess,
              let data = item as? Data,
              let decoded = try? JSONDecoder().decode(StoredIdentityRecord.self, from: data) else {
            return nil
        }
        return decoded
    }

    private func loadAllRecordsLocked() -> [StoredIdentityRecord] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: MTLSKeychainQuerySpec.metadataService,
            kSecAttrSynchronizable as String: false,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitAll,
        ]
        if let accessGroup {
            query[kSecAttrAccessGroup as String] = accessGroup
        }
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess else { return [] }
        let decoder = JSONDecoder()
        if let single = item as? Data {
            return (try? decoder.decode(StoredIdentityRecord.self, from: single)).map { [$0] } ?? []
        }
        if let array = item as? [Data] {
            return array.compactMap { try? decoder.decode(StoredIdentityRecord.self, from: $0) }
        }
        return []
    }

    private func loadRecordLocked(matchingOrigin origin: Origin) -> StoredIdentityRecord? {
        let target = origin.serialized.lowercased()
        let records = loadAllRecordsLocked()
            .filter { $0.metadata.originSerialized == target }
            .sorted { $0.metadata.importedAtEpochSec > $1.metadata.importedAtEpochSec }
        return records.first
    }

    private func metadataBaseQuery(account: String) -> [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: MTLSKeychainQuerySpec.metadataService,
            kSecAttrAccount as String: account,
        ]
        if let accessGroup {
            query[kSecAttrAccessGroup as String] = accessGroup
        }
        return query
    }
    #endif
}

/// Pure in-memory `MTLSClientCredentialProvider` & lifecycle store for unit testing
/// origin-bound mTLS challenge handling, origin-edit re-import preservation,
/// shared-certificate reference counting, and server-removal cleanup without Keychain.
public final class InMemoryMTLSIdentityStore: MTLSClientCredentialProvider, @unchecked Sendable {
    private struct Entry {
        let origin: Origin
        let certificateFingerprint: String
        let persistentRef: Data
        let identityLabel: String
    }

    private let lock = NSLock()
    private var entriesByProfileID: [UUID: Entry] = [:]
    /// Simulated underlying Keychain items keyed by certificate fingerprint so tests
    /// verify reference-counted deletion when two profiles share one certificate.
    private var storedKeychainItems: [String: MTLSURLCredentialBox?] = [:]

    public init() {}

    public func register(
        profileID: UUID,
        origin: Origin,
        certificateFingerprint: String? = nil,
        credentialBox: MTLSURLCredentialBox? = nil
    ) {
        let fingerprint = (certificateFingerprint ?? "cert-\(profileID.uuidString.lowercased())").lowercased()
        let persistentRef = Data("ref:\(fingerprint)".utf8)
        let label = "label:\(fingerprint)"
        lock.lock()
        // If replacing an existing identity on this profile, apply reference-counted removal first.
        removeIdentityLocked(forProfileID: profileID)
        storedKeychainItems[fingerprint] = credentialBox
        entriesByProfileID[profileID] = Entry(
            origin: origin,
            certificateFingerprint: fingerprint,
            persistentRef: persistentRef,
            identityLabel: label
        )
        lock.unlock()
    }

    public func hasUnderlyingKeychainItem(forFingerprint fingerprint: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return storedKeychainItems.keys.contains(fingerprint.lowercased())
    }

    public func removeIdentity(forProfileID profileID: UUID) {
        lock.lock()
        removeIdentityLocked(forProfileID: profileID)
        lock.unlock()
    }

    public func handleServerDeleted(_ profile: ServerProfile) {
        removeIdentity(forProfileID: profile.id)
    }

    public func handleServerOriginChanged(
        profileID: UUID,
        oldOrigin: Origin?,
        newOrigin: Origin?
    ) {
        lock.lock()
        defer { lock.unlock() }
        guard let existing = entriesByProfileID[profileID] else { return }
        guard MTLSIdentityLifecyclePolicy.shouldRevokeStoredIdentity(
            storedOrigin: existing.origin,
            newOrigin: newOrigin
        ) else {
            return
        }
        removeIdentityLocked(forProfileID: profileID)
    }

    public func hasIdentity(forOrigin origin: Origin) -> Bool {
        guard origin.scheme == "https" else { return false }
        lock.lock()
        defer { lock.unlock() }
        return entriesByProfileID.values.contains { entry in
            entry.origin == origin && storedKeychainItems.keys.contains(entry.certificateFingerprint)
        }
    }

    public func hasIdentity(forProfileID profileID: UUID) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard let entry = entriesByProfileID[profileID] else { return false }
        return storedKeychainItems.keys.contains(entry.certificateFingerprint)
    }

    public func credentialBox(forOrigin origin: Origin) -> MTLSURLCredentialBox? {
        guard origin.scheme == "https" else { return nil }
        lock.lock()
        defer { lock.unlock() }
        guard let entry = entriesByProfileID.values.first(where: { $0.origin == origin }) else {
            return nil
        }
        return storedKeychainItems[entry.certificateFingerprint] ?? nil
    }

    private func removeIdentityLocked(forProfileID profileID: UUID) {
        guard let existing = entriesByProfileID[profileID] else { return }
        let allRefs = entriesByProfileID.map { id, entry in
            MTLSStoredIdentityReference(
                profileID: id,
                persistentRef: entry.persistentRef,
                identityLabel: entry.identityLabel,
                certificateFingerprint: entry.certificateFingerprint
            )
        }
        let targetRef = MTLSStoredIdentityReference(
            profileID: profileID,
            persistentRef: existing.persistentRef,
            identityLabel: existing.identityLabel,
            certificateFingerprint: existing.certificateFingerprint
        )
        entriesByProfileID.removeValue(forKey: profileID)
        if MTLSIdentityLifecyclePolicy.shouldDeleteKeychainIdentity(
            removing: targetRef,
            allRecords: allRefs
        ) {
            storedKeychainItems.removeValue(forKey: existing.certificateFingerprint)
        }
    }
}
