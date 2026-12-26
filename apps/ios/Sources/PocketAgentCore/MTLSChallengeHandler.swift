import Foundation
#if canImport(Darwin)
import Darwin
#endif

/// Pure Foundation snapshot of a `URLAuthenticationChallenge`'s protection space
/// and retry state so mTLS origin-binding policy stays unit-testable without
/// constructing live TLS handshakes or Keychain items.
public struct MTLSChallengeMetadata: Equatable, Hashable, Sendable {
    public let authenticationMethod: String
    public let host: String
    public let port: Int
    public let protocolName: String?
    public let previousFailureCount: Int

    public init(
        authenticationMethod: String,
        host: String,
        port: Int,
        protocolName: String? = "https",
        previousFailureCount: Int = 0
    ) {
        self.authenticationMethod = authenticationMethod
        self.host = host
        self.port = port
        self.protocolName = protocolName
        self.previousFailureCount = max(0, previousFailureCount)
    }

    public init(challenge: URLAuthenticationChallenge) {
        let space = challenge.protectionSpace
        self.authenticationMethod = space.authenticationMethod
        self.host = space.host
        self.port = space.port
        self.protocolName = space.protocol
        self.previousFailureCount = max(0, challenge.previousFailureCount)
    }
}

/// Deterministic decision produced by `MTLSChallengePolicy`.
public enum MTLSChallengeDecision: Equatable, Hashable, Sendable {
    /// Non-mTLS challenge (including `NSURLAuthenticationMethodServerTrust`).
    /// Always preserve standard OS TLS verification — never weaken server trust.
    case performDefaultHandling
    /// Exact `(https, host, port)` match against `OriginGuard` with a registered identity.
    case useClientIdentity(origin: Origin)
    /// Client-certificate challenge did not match the exact `OriginGuard` origin
    /// (wrong host, subdomain, mismatched port, non-TLS protocol, or missing guard).
    /// Must NEVER present any client identity.
    case rejectWrongOrigin
    /// Server already rejected a previous client-certificate attempt on this handshake.
    /// Cancel immediately to prevent an infinite retry loop.
    case cancelAfterPriorFailure
    /// Origin matched `OriginGuard`, but no client identity is configured for this origin.
    case noIdentityConfigured
}

/// Non-secret display metadata for a locally imported mTLS client identity.
///
/// Security invariant: NEVER contains raw `.p12`/`.pfx` bytes, private key material,
/// passphrases, or session tokens. Never synced to iCloud.
public struct MTLSClientIdentityMetadata: Codable, Equatable, Hashable, Sendable {
    public let profileID: UUID
    public let originSerialized: String
    public let commonName: String
    public let sha256FingerprintPrefix: String
    public let importedAtEpochSec: Int

    public init(
        profileID: UUID,
        originSerialized: String,
        commonName: String,
        sha256FingerprintPrefix: String,
        importedAtEpochSec: Int = Int(Date().timeIntervalSince1970)
    ) {
        self.profileID = profileID
        self.originSerialized = originSerialized.lowercased()
        self.commonName = commonName
        self.sha256FingerprintPrefix = sha256FingerprintPrefix.lowercased()
        self.importedAtEpochSec = importedAtEpochSec
    }

    public var origin: Origin? {
        Origin(urlString: originSerialized)
    }
}

/// Pure Foundation descriptor of one stored per-profile mTLS record, used to make
/// Keychain lifecycle decisions (origin-edit revocation and shared-certificate
/// reference counting) cleanly testable without calling `Security.framework`.
public struct MTLSStoredIdentityReference: Equatable, Hashable, Sendable {
    public let profileID: UUID
    public let persistentRef: Data?
    public let identityLabel: String
    public let certificateFingerprint: String

    public init(
        profileID: UUID,
        persistentRef: Data?,
        identityLabel: String,
        certificateFingerprint: String
    ) {
        self.profileID = profileID
        self.persistentRef = persistentRef
        self.identityLabel = identityLabel
        self.certificateFingerprint = certificateFingerprint.lowercased()
    }
}

/// Pure Foundation lifecycle policy for mTLS client identities stored per server profile.
public enum MTLSIdentityLifecyclePolicy {
    /// Returns `true` when an existing stored identity for a profile must be revoked
    /// upon saving a profile update (`newOrigin`).
    ///
    /// Preserves an identity that is already bound to `newOrigin` (for example, when
    /// the user edited the server URL and re-imported a replacement `.p12` for the new
    /// HTTPS origin before tapping Save). Revokes when `storedOrigin` is missing,
    /// `newOrigin` is missing or non-HTTPS (e.g. downgraded to HTTP), or the origins differ.
    public static func shouldRevokeStoredIdentity(
        storedOrigin: Origin?,
        newOrigin: Origin?
    ) -> Bool {
        guard let storedOrigin,
              let newOrigin,
              newOrigin.scheme == "https" else {
            return true
        }
        return storedOrigin != newOrigin
    }

    /// Returns `true` only when no OTHER stored profile record still references the
    /// same underlying Keychain `SecIdentity` item (matching `persistentRef`,
    /// `certificateFingerprint`, or `identityLabel`).
    ///
    /// Prevents removing one profile from deleting a Keychain identity shared with
    /// another saved server profile that imported the same `.p12` certificate.
    public static func shouldDeleteKeychainIdentity(
        removing target: MTLSStoredIdentityReference,
        allRecords: [MTLSStoredIdentityReference]
    ) -> Bool {
        for other in allRecords where other.profileID != target.profileID {
            if let targetRef = target.persistentRef,
               let otherRef = other.persistentRef,
               !targetRef.isEmpty,
               targetRef == otherRef {
                return false
            }
            if !target.certificateFingerprint.isEmpty,
               !other.certificateFingerprint.isEmpty,
               target.certificateFingerprint == other.certificateFingerprint {
                return false
            }
            if !target.identityLabel.isEmpty,
               target.identityLabel == other.identityLabel {
                return false
            }
        }
        return true
    }

    /// Returns `true` when `error` is a URLSession TLS client-certificate failure
    /// (`NSURLErrorClientCertificateRequired` / `NSURLErrorClientCertificateRejected`).
    public static func isClientCertificateTransportError(_ error: Error) -> Bool {
        let nsError = error as NSError
        guard nsError.domain == NSURLErrorDomain else { return false }
        return nsError.code == NSURLErrorClientCertificateRequired
            || nsError.code == NSURLErrorClientCertificateRejected
    }

    /// Evaluates whether an app extension (such as Share Extension) can send directly
    /// to a profile that may require mTLS.
    ///
    /// On `PaidRelease`, the main app and Share Extension share the
    /// `$(AppIdentifierPrefix)com.shifamily.pocketagent.shared` Keychain access group,
    /// so `hasLocalIdentity == true` allows direct mTLS presentation. If the profile is
    /// known to use mTLS in the main app (`profileUsesMTLS == true`) but the extension
    /// cannot read the identity (`hasLocalIdentity == false`, e.g. missing shared Keychain
    /// access group or unmigrated Keychain item), returns a clear user-facing error
    /// instructing the user to open PocketAgent rather than failing silently.
    public static func extensionAccessError(
        profileUsesMTLS: Bool,
        hasLocalIdentity: Bool
    ) -> String? {
        guard profileUsesMTLS, !hasLocalIdentity else {
            return nil
        }
        return "This server requires a client certificate that is not accessible from the Share Sheet — open PocketAgent to send."
    }
}

/// Pure Foundation Keychain query attributes for a server profile's mTLS client
/// identity, testable without accessing the OS Keychain.
///
/// Security invariants:
/// - `accessibleAfterFirstUnlockThisDeviceOnly == true` (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`)
/// - `synchronizable == false` (`kSecAttrSynchronizable = kCFBooleanFalse` — NEVER synced to iCloud)
/// - Scoped strictly by `(profileID, originSerialized)`.
public struct MTLSKeychainQuerySpec: Equatable, Hashable, Sendable {
    public static let identityLabelPrefix = "com.shifamily.pocketagent.mtls.identity."
    public static let metadataService = "com.shifamily.pocketagent.mtls.metadata.v1"

    public let profileID: UUID
    public let originSerialized: String
    public let identityLabel: String
    public let metadataService: String
    public let metadataAccount: String
    public let accessGroup: String?
    public let accessibleAfterFirstUnlockThisDeviceOnly: Bool
    public let synchronizable: Bool

    public init(
        profileID: UUID,
        origin: Origin,
        accessGroup: String? = AppGroupConfig.resolveKeychainAccessGroup()
    ) {
        let normalizedProfile = profileID.uuidString.lowercased()
        let normalizedOrigin = origin.serialized.lowercased()
        self.profileID = profileID
        self.originSerialized = normalizedOrigin
        self.identityLabel = "\(Self.identityLabelPrefix)\(normalizedProfile)|\(normalizedOrigin)"
        self.metadataService = Self.metadataService
        self.metadataAccount = normalizedProfile
        self.accessGroup = accessGroup
        self.accessibleAfterFirstUnlockThisDeviceOnly = true
        self.synchronizable = false
    }
}

/// Pure Foundation helper that wipes mutable UTF-8 passphrase buffers in place.
public enum MTLSPassphraseZeroizer {
    /// Overwrites every byte in `bytes` with `0` and empties the array.
    /// Uses C11 `memset_s` on Darwin so the compiler cannot optimize away the wipe.
    public static func zeroize(_ bytes: inout [UInt8]) {
        if !bytes.isEmpty {
            let count = bytes.count
            bytes.withUnsafeMutableBytes { rawBuffer in
                guard let base = rawBuffer.baseAddress else { return }
                #if canImport(Darwin)
                _ = memset_s(base, count, 0, count)
                #else
                let ptr = base.assumingMemoryBound(to: UInt8.self)
                for idx in 0..<count {
                    ptr[idx] = 0
                }
                #endif
            }
        }
        bytes.removeAll(keepingCapacity: false)
    }

    /// Runs `body` with a mutable UTF-8 copy of `passphrase`, zeroing the temporary
    /// byte buffer immediately on scope exit (whether `body` succeeds or throws).
    public static func withZeroizedUTF8<T>(
        _ passphrase: String,
        _ body: (inout [UInt8]) throws -> T
    ) rethrows -> T {
        var bytes = Array(passphrase.utf8)
        defer { zeroize(&bytes) }
        return try body(&bytes)
    }
}

/// Pure Foundation mTLS authentication-challenge policy.
///
/// Enforces:
/// 1. Only `NSURLAuthenticationMethodClientCertificate` may ever resolve to a
///    client identity; `NSURLAuthenticationMethodServerTrust` and all other
///    methods ALWAYS return `.performDefaultHandling` (never weakening TLS
///    server-certificate verification).
/// 2. The challenge's `(https, host, port)` MUST strictly match `OriginGuard`'s
///    allowed origin (exact host, exact port, HTTPS only — no subdomains, no
///    port drift, no plain HTTP).
/// 3. Prior client-cert failure (`previousFailureCount > 0`) cancels immediately
///    instead of looping.
public enum MTLSChallengePolicy {
    /// Canonicalizes a client-certificate challenge's protection space into an
    /// `https` `Origin`, returning `nil` for non-TLS protocols or invalid host/port.
    public static func normalizedOrigin(for challenge: MTLSChallengeMetadata) -> Origin? {
        guard challenge.authenticationMethod == NSURLAuthenticationMethodClientCertificate else {
            return nil
        }

        if let proto = challenge.protocolName?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           !proto.isEmpty {
            // Client certificates are valid strictly on TLS transports (`https` / `wss`).
            // Explicitly reject `http`, `ws`, or unknown protocols.
            guard proto == "https" || proto == "wss" else {
                return nil
            }
        }

        guard challenge.port >= 0, challenge.port <= 65535 else {
            return nil
        }
        let normalizedPort: Int? = challenge.port == 0 ? 443 : challenge.port
        return Origin(scheme: "https", host: challenge.host, port: normalizedPort)
    }

    /// Evaluates whether a client identity may be presented for `challenge`.
    public static func evaluate(
        challenge: MTLSChallengeMetadata,
        originGuard: OriginGuard?,
        hasRegisteredIdentity: (Origin) -> Bool
    ) -> MTLSChallengeDecision {
        // Never intercept server-trust or non-client-cert challenges.
        guard challenge.authenticationMethod == NSURLAuthenticationMethodClientCertificate else {
            return .performDefaultHandling
        }

        guard let originGuard,
              originGuard.allowedOrigin.scheme == "https",
              let challengeOrigin = normalizedOrigin(for: challenge),
              challengeOrigin == originGuard.allowedOrigin else {
            return .rejectWrongOrigin
        }

        if challenge.previousFailureCount > 0 {
            return .cancelAfterPriorFailure
        }

        guard hasRegisteredIdentity(challengeOrigin) else {
            return .noIdentityConfigured
        }

        return .useClientIdentity(origin: challengeOrigin)
    }
}

/// Wrapper keeping immutable `URLCredential` values Swift 6 `Sendable`-safe.
public struct MTLSURLCredentialBox: @unchecked Sendable {
    public let credential: URLCredential

    public init(_ credential: URLCredential) {
        self.credential = credential
    }
}

/// Seam providing origin-bound mTLS client credentials to `MTLSChallengeHandler`.
public protocol MTLSClientCredentialProvider: Sendable {
    func hasIdentity(forOrigin origin: Origin) -> Bool
    func credentialBox(forOrigin origin: Origin) -> MTLSURLCredentialBox?
}

/// Process-wide default `MTLSClientCredentialProvider` registry used by shared
/// `URLSession` transports and `WKNavigationDelegate` when no test provider is injected.
public final class MTLSIdentityRegistry: @unchecked Sendable {
    public static let shared = MTLSIdentityRegistry()

    private let lock = NSLock()
    private var overrideProvider: (any MTLSClientCredentialProvider)?

    public init() {}

    public var currentProvider: any MTLSClientCredentialProvider {
        lock.lock()
        let custom = overrideProvider
        lock.unlock()
        if let custom {
            return custom
        }
        #if canImport(Security)
        return ClientIdentityStore.shared
        #else
        return EmptyMTLSClientCredentialProvider()
        #endif
    }

    /// Overrides the default provider (intended for tests). Pass `nil` to restore default.
    public func setOverrideProvider(_ provider: (any MTLSClientCredentialProvider)?) {
        lock.lock()
        overrideProvider = provider
        lock.unlock()
    }
}

public struct EmptyMTLSClientCredentialProvider: MTLSClientCredentialProvider, Sendable {
    public init() {}

    public func hasIdentity(forOrigin origin: Origin) -> Bool {
        false
    }

    public func credentialBox(forOrigin origin: Origin) -> MTLSURLCredentialBox? {
        nil
    }
}

/// Resolves `URLAuthenticationChallenge` callbacks for both `URLSession` delegates
/// and `WKNavigationDelegate` (`webView(_:didReceive:completionHandler:)`),
/// strictly enforcing `OriginGuard` exact host/port matching and preserving OS
/// TLS server-trust verification.
public enum MTLSChallengeHandler {
    /// Evaluates a challenge and produces the exact `(AuthChallengeDisposition, URLCredential?)`
    /// pair without weakening server-trust validation.
    ///
    /// - Parameter cancelOnWrongOrigin: When `true` (strict same-origin `URLSession` clients),
    ///   wrong-origin client-cert challenges return `.cancelAuthenticationChallenge`. When `false`
    ///   (`WKWebView`, which may load third-party SSO redirects), wrong-origin challenges return
    ///   `.performDefaultHandling` with `nil` credential so PocketAgent's identity is never sent.
    public static func resolve(
        challenge: URLAuthenticationChallenge,
        originGuard: OriginGuard?,
        provider: (any MTLSClientCredentialProvider)? = nil,
        cancelOnWrongOrigin: Bool
    ) -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        let resolvedProvider = provider ?? MTLSIdentityRegistry.shared.currentProvider
        let metadata = MTLSChallengeMetadata(challenge: challenge)
        let decision = MTLSChallengePolicy.evaluate(
            challenge: metadata,
            originGuard: originGuard,
            hasRegisteredIdentity: { resolvedProvider.hasIdentity(forOrigin: $0) }
        )

        switch decision {
        case .performDefaultHandling, .noIdentityConfigured:
            return (.performDefaultHandling, nil)
        case .cancelAfterPriorFailure:
            return (.cancelAuthenticationChallenge, nil)
        case .rejectWrongOrigin:
            return (cancelOnWrongOrigin ? .cancelAuthenticationChallenge : .performDefaultHandling, nil)
        case .useClientIdentity(let origin):
            if let box = resolvedProvider.credentialBox(forOrigin: origin) {
                return (.useCredential, box.credential)
            }
            return (.performDefaultHandling, nil)
        }
    }

    public static func handleURLSessionChallenge(
        _ challenge: URLAuthenticationChallenge,
        originGuard: OriginGuard?,
        provider: (any MTLSClientCredentialProvider)? = nil,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        let (disposition, credential) = resolve(
            challenge: challenge,
            originGuard: originGuard,
            provider: provider,
            cancelOnWrongOrigin: true
        )
        completionHandler(disposition, credential)
    }

    @MainActor
    public static func handleWebViewChallenge(
        _ challenge: URLAuthenticationChallenge,
        originGuard: OriginGuard?,
        provider: (any MTLSClientCredentialProvider)? = nil,
        completionHandler: @escaping @MainActor (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        let (disposition, credential) = resolve(
            challenge: challenge,
            originGuard: originGuard,
            provider: provider,
            cancelOnWrongOrigin: false
        )
        completionHandler(disposition, credential)
    }
}
