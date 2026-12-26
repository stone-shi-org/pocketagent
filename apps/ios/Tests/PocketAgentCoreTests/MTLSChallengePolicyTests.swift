import Foundation
import XCTest
@testable import PocketAgentCore

final class MTLSChallengePolicyTests: XCTestCase {
    // MARK: - Exact Host/Port Origin Binding

    func testPresentsClientIdentityOnExactHTTPSOriginMatch() throws {
        let origin = try XCTUnwrap(Origin(urlString: "https://hub.example.com"))
        let guardObj = OriginGuard(allowedOrigin: origin)
        let store = InMemoryMTLSIdentityStore()
        store.register(profileID: UUID(), origin: origin)

        // Explicit port 443
        let challengeExplicit = MTLSChallengeMetadata(
            authenticationMethod: NSURLAuthenticationMethodClientCertificate,
            host: "HUB.Example.COM",
            port: 443,
            protocolName: "https",
            previousFailureCount: 0
        )
        XCTAssertEqual(
            MTLSChallengePolicy.evaluate(
                challenge: challengeExplicit,
                originGuard: guardObj,
                hasRegisteredIdentity: { store.hasIdentity(forOrigin: $0) }
            ),
            .useClientIdentity(origin: origin)
        )

        // Port 0 (default port sentinel reported by some WebKit/URLSession paths)
        let challengeDefaultPort = MTLSChallengeMetadata(
            authenticationMethod: NSURLAuthenticationMethodClientCertificate,
            host: "hub.example.com",
            port: 0,
            protocolName: "https",
            previousFailureCount: 0
        )
        XCTAssertEqual(
            MTLSChallengePolicy.evaluate(
                challenge: challengeDefaultPort,
                originGuard: guardObj,
                hasRegisteredIdentity: { store.hasIdentity(forOrigin: $0) }
            ),
            .useClientIdentity(origin: origin)
        )

        // WebSocket TLS (`wss`) against the same host/port
        let challengeWSS = MTLSChallengeMetadata(
            authenticationMethod: NSURLAuthenticationMethodClientCertificate,
            host: "hub.example.com",
            port: 443,
            protocolName: "wss",
            previousFailureCount: 0
        )
        XCTAssertEqual(
            MTLSChallengePolicy.evaluate(
                challenge: challengeWSS,
                originGuard: guardObj,
                hasRegisteredIdentity: { store.hasIdentity(forOrigin: $0) }
            ),
            .useClientIdentity(origin: origin)
        )
    }

    func testPresentsClientIdentityOnExactCustomPortAndIPv6Origin() throws {
        let customPortOrigin = try XCTUnwrap(Origin(urlString: "https://zero-trust.example.com:8443"))
        let customGuard = OriginGuard(allowedOrigin: customPortOrigin)
        let store = InMemoryMTLSIdentityStore()
        store.register(profileID: UUID(), origin: customPortOrigin)

        let matching = MTLSChallengeMetadata(
            authenticationMethod: NSURLAuthenticationMethodClientCertificate,
            host: "zero-trust.example.com",
            port: 8443,
            protocolName: "https"
        )
        XCTAssertEqual(
            MTLSChallengePolicy.evaluate(
                challenge: matching,
                originGuard: customGuard,
                hasRegisteredIdentity: { store.hasIdentity(forOrigin: $0) }
            ),
            .useClientIdentity(origin: customPortOrigin)
        )

        let ipv6Origin = try XCTUnwrap(Origin(urlString: "https://[fd7a:115c:a1e0::1]:8443"))
        let ipv6Guard = OriginGuard(allowedOrigin: ipv6Origin)
        store.register(profileID: UUID(), origin: ipv6Origin)

        let ipv6Challenge = MTLSChallengeMetadata(
            authenticationMethod: NSURLAuthenticationMethodClientCertificate,
            host: "FD7A:115C:A1E0::1",
            port: 8443,
            protocolName: "https"
        )
        XCTAssertEqual(
            MTLSChallengePolicy.evaluate(
                challenge: ipv6Challenge,
                originGuard: ipv6Guard,
                hasRegisteredIdentity: { store.hasIdentity(forOrigin: $0) }
            ),
            .useClientIdentity(origin: ipv6Origin)
        )
    }

    // MARK: - Wrong-Origin Rejection

    func testRejectsWrongHostSubdomainPortSchemeAndMissingGuard() throws {
        let allowed = try XCTUnwrap(Origin(urlString: "https://hub.example.com:8443"))
        let guardObj = OriginGuard(allowedOrigin: allowed)
        let store = InMemoryMTLSIdentityStore()
        store.register(profileID: UUID(), origin: allowed)

        let wrongChallenges: [(String, MTLSChallengeMetadata)] = [
            (
                "different host",
                MTLSChallengeMetadata(
                    authenticationMethod: NSURLAuthenticationMethodClientCertificate,
                    host: "evil.example.com",
                    port: 8443,
                    protocolName: "https"
                )
            ),
            (
                "subdomain spoofing",
                MTLSChallengeMetadata(
                    authenticationMethod: NSURLAuthenticationMethodClientCertificate,
                    host: "sub.hub.example.com",
                    port: 8443,
                    protocolName: "https"
                )
            ),
            (
                "parent domain mismatch",
                MTLSChallengeMetadata(
                    authenticationMethod: NSURLAuthenticationMethodClientCertificate,
                    host: "example.com",
                    port: 8443,
                    protocolName: "https"
                )
            ),
            (
                "trailing dot host mismatch",
                MTLSChallengeMetadata(
                    authenticationMethod: NSURLAuthenticationMethodClientCertificate,
                    host: "hub.example.com.",
                    port: 8443,
                    protocolName: "https"
                )
            ),
            (
                "wrong port (443 vs 8443)",
                MTLSChallengeMetadata(
                    authenticationMethod: NSURLAuthenticationMethodClientCertificate,
                    host: "hub.example.com",
                    port: 443,
                    protocolName: "https"
                )
            ),
            (
                "wrong port (8444 vs 8443)",
                MTLSChallengeMetadata(
                    authenticationMethod: NSURLAuthenticationMethodClientCertificate,
                    host: "hub.example.com",
                    port: 8444,
                    protocolName: "https"
                )
            ),
            (
                "non-TLS protocol http",
                MTLSChallengeMetadata(
                    authenticationMethod: NSURLAuthenticationMethodClientCertificate,
                    host: "hub.example.com",
                    port: 8443,
                    protocolName: "http"
                )
            ),
            (
                "non-TLS protocol ws",
                MTLSChallengeMetadata(
                    authenticationMethod: NSURLAuthenticationMethodClientCertificate,
                    host: "hub.example.com",
                    port: 8443,
                    protocolName: "ws"
                )
            ),
            (
                "negative port",
                MTLSChallengeMetadata(
                    authenticationMethod: NSURLAuthenticationMethodClientCertificate,
                    host: "hub.example.com",
                    port: -1,
                    protocolName: "https"
                )
            ),
            (
                "out-of-range port",
                MTLSChallengeMetadata(
                    authenticationMethod: NSURLAuthenticationMethodClientCertificate,
                    host: "hub.example.com",
                    port: 70000,
                    protocolName: "https"
                )
            ),
        ]

        for (label, challenge) in wrongChallenges {
            let decision = MTLSChallengePolicy.evaluate(
                challenge: challenge,
                originGuard: guardObj,
                hasRegisteredIdentity: { store.hasIdentity(forOrigin: $0) }
            )
            XCTAssertEqual(decision, .rejectWrongOrigin, "Expected rejectWrongOrigin for \(label)")
        }

        // Nil OriginGuard must never present an identity.
        let matchingHostChallenge = MTLSChallengeMetadata(
            authenticationMethod: NSURLAuthenticationMethodClientCertificate,
            host: "hub.example.com",
            port: 8443,
            protocolName: "https"
        )
        XCTAssertEqual(
            MTLSChallengePolicy.evaluate(
                challenge: matchingHostChallenge,
                originGuard: nil,
                hasRegisteredIdentity: { store.hasIdentity(forOrigin: $0) }
            ),
            .rejectWrongOrigin
        )

        // Plain HTTP OriginGuard must never present an mTLS identity.
        let plainHTTPGuard = try XCTUnwrap(OriginGuard(allowedURLString: "http://192.168.1.10:8787"))
        let plainHTTPChallenge = MTLSChallengeMetadata(
            authenticationMethod: NSURLAuthenticationMethodClientCertificate,
            host: "192.168.1.10",
            port: 8787,
            protocolName: "https"
        )
        XCTAssertEqual(
            MTLSChallengePolicy.evaluate(
                challenge: plainHTTPChallenge,
                originGuard: plainHTTPGuard,
                hasRegisteredIdentity: { _ in true }
            ),
            .rejectWrongOrigin
        )
    }

    // MARK: - Server Trust Preservation & Retry Guard

    func testNeverWeakensServerTrustValidation() throws {
        let allowed = try XCTUnwrap(Origin(urlString: "https://hub.example.com"))
        let guardObj = OriginGuard(allowedOrigin: allowed)

        for method in [
            NSURLAuthenticationMethodServerTrust,
            NSURLAuthenticationMethodHTTPBasic,
            NSURLAuthenticationMethodDefault,
        ] {
            let challenge = MTLSChallengeMetadata(
                authenticationMethod: method,
                host: "hub.example.com",
                port: 443,
                protocolName: "https",
                previousFailureCount: 0
            )
            XCTAssertEqual(
                MTLSChallengePolicy.evaluate(
                    challenge: challenge,
                    originGuard: guardObj,
                    hasRegisteredIdentity: { _ in true }
                ),
                .performDefaultHandling,
                "Expected performDefaultHandling for \(method)"
            )
        }
    }

    func testCancelsAfterPriorClientCertFailure() throws {
        let allowed = try XCTUnwrap(Origin(urlString: "https://hub.example.com"))
        let guardObj = OriginGuard(allowedOrigin: allowed)

        let retried = MTLSChallengeMetadata(
            authenticationMethod: NSURLAuthenticationMethodClientCertificate,
            host: "hub.example.com",
            port: 443,
            protocolName: "https",
            previousFailureCount: 1
        )
        XCTAssertEqual(
            MTLSChallengePolicy.evaluate(
                challenge: retried,
                originGuard: guardObj,
                hasRegisteredIdentity: { _ in true }
            ),
            .cancelAfterPriorFailure
        )
    }

    // MARK: - Server Removal & Origin Change Cleanup

    func testCleanupOnServerRemovalAndOriginChange() throws {
        let profile = try ServerProfile(
            name: "Zero Trust Hub",
            urlString: "https://zt.example.com:8443"
        )
        let origin = try XCTUnwrap(profile.origin)
        let guardObj = OriginGuard(allowedOrigin: origin)
        let store = InMemoryMTLSIdentityStore()
        store.register(profileID: profile.id, origin: origin)

        let challenge = MTLSChallengeMetadata(
            authenticationMethod: NSURLAuthenticationMethodClientCertificate,
            host: "zt.example.com",
            port: 8443,
            protocolName: "https"
        )

        XCTAssertEqual(
            MTLSChallengePolicy.evaluate(
                challenge: challenge,
                originGuard: guardObj,
                hasRegisteredIdentity: { store.hasIdentity(forOrigin: $0) }
            ),
            .useClientIdentity(origin: origin)
        )

        // Same-origin edit (e.g. display name rename) preserves identity binding.
        store.handleServerOriginChanged(
            profileID: profile.id,
            oldOrigin: origin,
            newOrigin: origin
        )
        XCTAssertTrue(store.hasIdentity(forOrigin: origin))

        // Origin change immediately revokes old identity binding.
        let newOrigin = try XCTUnwrap(Origin(urlString: "https://other.example.com:8443"))
        store.handleServerOriginChanged(
            profileID: profile.id,
            oldOrigin: origin,
            newOrigin: newOrigin
        )
        XCTAssertFalse(store.hasIdentity(forOrigin: origin))
        XCTAssertFalse(store.hasIdentity(forOrigin: newOrigin))
        XCTAssertEqual(
            MTLSChallengePolicy.evaluate(
                challenge: challenge,
                originGuard: guardObj,
                hasRegisteredIdentity: { store.hasIdentity(forOrigin: $0) }
            ),
            .noIdentityConfigured
        )

        // Re-register and verify deletion on server removal.
        store.register(profileID: profile.id, origin: origin)
        XCTAssertTrue(store.hasIdentity(forOrigin: origin))
        store.handleServerDeleted(profile)
        XCTAssertFalse(store.hasIdentity(forOrigin: origin))
        XCTAssertEqual(
            MTLSChallengePolicy.evaluate(
                challenge: challenge,
                originGuard: guardObj,
                hasRegisteredIdentity: { store.hasIdentity(forOrigin: $0) }
            ),
            .noIdentityConfigured
        )
    }

    // MARK: - Keychain Spec, Passphrase Zeroizer & Input Validation

    func testKeychainQuerySpecEnforcesDeviceOnlyAndNeverICloudSynced() throws {
        let profileID = UUID()
        let origin = try XCTUnwrap(Origin(urlString: "https://zt.example.com:8443"))
        let spec = MTLSKeychainQuerySpec(
            profileID: profileID,
            origin: origin,
            accessGroup: nil
        )
        XCTAssertTrue(spec.accessibleAfterFirstUnlockThisDeviceOnly)
        XCTAssertFalse(spec.synchronizable, "mTLS identities must NEVER sync to iCloud")
        XCTAssertTrue(spec.identityLabel.contains(profileID.uuidString.lowercased()))
        XCTAssertTrue(spec.identityLabel.contains("https://zt.example.com:8443"))
        XCTAssertEqual(spec.metadataAccount, profileID.uuidString.lowercased())
    }

    func testPassphraseZeroizerWipesMutableBuffers() {
        var bytes = Array("super-secret-p12-passphrase".utf8)
        XCTAssertFalse(bytes.isEmpty)
        MTLSPassphraseZeroizer.zeroize(&bytes)
        XCTAssertTrue(bytes.isEmpty)

        // Also verifies passphrase bytes are zeroed when PKCS#12 import rejects invalid input.
        var importBytes = Array("passphrase-to-wipe".utf8)
        let store = ClientIdentityStore(accessGroup: nil)
        let httpOrigin = Origin(urlString: "http://192.168.1.5:8787")!
        do {
            _ = try store.importPKCS12(
                data: Data([0x01, 0x02, 0x03]),
                passphraseBytes: &importBytes,
                forProfileID: UUID(),
                origin: httpOrigin
            )
            XCTFail("Expected httpsRequired error")
        } catch {
            XCTAssertEqual(error as? MTLSImportError, .httpsRequired)
        }
        XCTAssertTrue(importBytes.isEmpty, "Passphrase buffer must be wiped even on error")

        var emptyDataPass = Array("wipe-me-too".utf8)
        let httpsOrigin = Origin(urlString: "https://hub.example.com")!
        do {
            _ = try store.importPKCS12(
                data: Data(),
                passphraseBytes: &emptyDataPass,
                forProfileID: UUID(),
                origin: httpsOrigin
            )
            XCTFail("Expected emptyData error")
        } catch {
            XCTAssertEqual(error as? MTLSImportError, .emptyData)
        }
        XCTAssertTrue(emptyDataPass.isEmpty)

        var oversizedPass = Array("wipe-oversized".utf8)
        do {
            _ = try store.importPKCS12(
                data: Data(repeating: 0xAB, count: ClientIdentityStore.maxPKCS12Bytes + 1),
                passphraseBytes: &oversizedPass,
                forProfileID: UUID(),
                origin: httpsOrigin
            )
            XCTFail("Expected fileTooLarge error")
        } catch {
            XCTAssertEqual(error as? MTLSImportError, .fileTooLarge(maxBytes: ClientIdentityStore.maxPKCS12Bytes))
        }
        XCTAssertTrue(oversizedPass.isEmpty)
    }
}
