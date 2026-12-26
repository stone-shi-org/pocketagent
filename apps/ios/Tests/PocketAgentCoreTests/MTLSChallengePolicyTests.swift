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

    // MARK: - Origin-Edit Re-Import Preservation (PA-365 Round 1)

    func testOriginChangePolicyPreservesReimportedIdentityAndRevokesStaleOrigin() throws {
        let oldOrigin = try XCTUnwrap(Origin(urlString: "https://old.example.com:8443"))
        let newOrigin = try XCTUnwrap(Origin(urlString: "https://new.example.com:8443"))
        let httpOrigin = try XCTUnwrap(Origin(urlString: "http://new.example.com:8787"))

        // Pure Foundation policy checks.
        XCTAssertFalse(
            MTLSIdentityLifecyclePolicy.shouldRevokeStoredIdentity(
                storedOrigin: newOrigin,
                newOrigin: newOrigin
            ),
            "Identity already re-imported for the new HTTPS origin must be preserved on Save"
        )
        XCTAssertTrue(
            MTLSIdentityLifecyclePolicy.shouldRevokeStoredIdentity(
                storedOrigin: oldOrigin,
                newOrigin: newOrigin
            ),
            "Identity still bound to the old origin must be revoked when origin changes"
        )
        XCTAssertTrue(
            MTLSIdentityLifecyclePolicy.shouldRevokeStoredIdentity(
                storedOrigin: oldOrigin,
                newOrigin: httpOrigin
            ),
            "Downgrading a profile to plain HTTP must revoke any stored mTLS identity"
        )
        XCTAssertTrue(
            MTLSIdentityLifecyclePolicy.shouldRevokeStoredIdentity(
                storedOrigin: oldOrigin,
                newOrigin: nil
            )
        )
        XCTAssertTrue(
            MTLSIdentityLifecyclePolicy.shouldRevokeStoredIdentity(
                storedOrigin: nil,
                newOrigin: newOrigin
            )
        )

        // End-to-end edit flow simulation: edit URL old -> new, re-import cert for new
        // BEFORE tapping Save, then invoke `handleServerOriginChanged` on Save.
        let profile = try ServerProfile(name: "Zero Trust", urlString: "https://old.example.com:8443")
        let store = InMemoryMTLSIdentityStore()
        store.register(profileID: profile.id, origin: oldOrigin, certificateFingerprint: "fp-old")

        // User edits URL to `newOrigin` and re-imports replacement cert before tapping Save.
        store.register(profileID: profile.id, origin: newOrigin, certificateFingerprint: "fp-new")

        // Save calls `handleServerOriginChanged(profileID:, oldOrigin:, newOrigin:)`.
        store.handleServerOriginChanged(
            profileID: profile.id,
            oldOrigin: oldOrigin,
            newOrigin: newOrigin
        )
        XCTAssertTrue(
            store.hasIdentity(forOrigin: newOrigin),
            "Re-imported identity for newOrigin must survive Save"
        )
        XCTAssertFalse(store.hasUnderlyingKeychainItem(forFingerprint: "fp-old"))
        XCTAssertTrue(store.hasUnderlyingKeychainItem(forFingerprint: "fp-new"))

        let newGuard = OriginGuard(allowedOrigin: newOrigin)
        let newChallenge = MTLSChallengeMetadata(
            authenticationMethod: NSURLAuthenticationMethodClientCertificate,
            host: "new.example.com",
            port: 8443,
            protocolName: "https"
        )
        XCTAssertEqual(
            MTLSChallengePolicy.evaluate(
                challenge: newChallenge,
                originGuard: newGuard,
                hasRegisteredIdentity: { store.hasIdentity(forOrigin: $0) }
            ),
            .useClientIdentity(origin: newOrigin)
        )

        // Contrast: editing URL to a third origin WITHOUT re-importing MUST revoke `fp-new`.
        let thirdOrigin = try XCTUnwrap(Origin(urlString: "https://third.example.com:8443"))
        store.handleServerOriginChanged(
            profileID: profile.id,
            oldOrigin: newOrigin,
            newOrigin: thirdOrigin
        )
        XCTAssertFalse(store.hasIdentity(forOrigin: newOrigin))
        XCTAssertFalse(store.hasIdentity(forOrigin: thirdOrigin))
        XCTAssertFalse(store.hasUnderlyingKeychainItem(forFingerprint: "fp-new"))
    }

    // MARK: - Shared Certificate Reference Counting (PA-365 Round 1)

    func testSharedCertificateReferenceCountingPreservesKeychainItemUntilLastProfileRemoved() throws {
        let profileA = try ServerProfile(name: "Hub A", urlString: "https://a.example.com")
        let profileB = try ServerProfile(name: "Hub B", urlString: "https://b.example.com")
        let profileC = try ServerProfile(name: "Hub C", urlString: "https://c.example.com")
        let sharedRef = Data("shared-keychain-persistent-ref".utf8)
        let distinctRef = Data("distinct-keychain-persistent-ref".utf8)

        let refA = MTLSStoredIdentityReference(
            profileID: profileA.id,
            persistentRef: sharedRef,
            identityLabel: "label-shared",
            certificateFingerprint: "aaaa1111"
        )
        let refB = MTLSStoredIdentityReference(
            profileID: profileB.id,
            persistentRef: sharedRef,
            identityLabel: "label-shared",
            certificateFingerprint: "aaaa1111"
        )
        let refC = MTLSStoredIdentityReference(
            profileID: profileC.id,
            persistentRef: distinctRef,
            identityLabel: "label-distinct",
            certificateFingerprint: "bbbb2222"
        )

        // Removing Profile A while Profile B still references the same cert MUST NOT delete Keychain item.
        XCTAssertFalse(
            MTLSIdentityLifecyclePolicy.shouldDeleteKeychainIdentity(
                removing: refA,
                allRecords: [refA, refB, refC]
            )
        )
        // Even if persistentRef is nil, matching certificateFingerprint still protects the shared item.
        let refANoPers = MTLSStoredIdentityReference(
            profileID: profileA.id,
            persistentRef: nil,
            identityLabel: "label-a",
            certificateFingerprint: "aaaa1111"
        )
        let refBNoPers = MTLSStoredIdentityReference(
            profileID: profileB.id,
            persistentRef: nil,
            identityLabel: "label-b",
            certificateFingerprint: "aaaa1111"
        )
        XCTAssertFalse(
            MTLSIdentityLifecyclePolicy.shouldDeleteKeychainIdentity(
                removing: refANoPers,
                allRecords: [refANoPers, refBNoPers]
            )
        )

        // Removing Profile C (distinct cert) MAY delete its own Keychain item immediately.
        XCTAssertTrue(
            MTLSIdentityLifecyclePolicy.shouldDeleteKeychainIdentity(
                removing: refC,
                allRecords: [refA, refB, refC]
            )
        )
        // Removing Profile B once Profile A is already gone deletes the shared item cleanly.
        XCTAssertTrue(
            MTLSIdentityLifecyclePolicy.shouldDeleteKeychainIdentity(
                removing: refB,
                allRecords: [refB]
            )
        )

        // End-to-end InMemoryMTLSIdentityStore verification with shared certificate.
        let originA = try XCTUnwrap(profileA.origin)
        let originB = try XCTUnwrap(profileB.origin)
        let store = InMemoryMTLSIdentityStore()
        store.register(profileID: profileA.id, origin: originA, certificateFingerprint: "shared-corp-fp")
        store.register(profileID: profileB.id, origin: originB, certificateFingerprint: "shared-corp-fp")

        XCTAssertTrue(store.hasIdentity(forOrigin: originA))
        XCTAssertTrue(store.hasIdentity(forOrigin: originB))
        XCTAssertTrue(store.hasUnderlyingKeychainItem(forFingerprint: "shared-corp-fp"))

        // Delete Profile A -> Profile B stays working and Keychain item stays intact.
        store.handleServerDeleted(profileA)
        XCTAssertFalse(store.hasIdentity(forOrigin: originA))
        XCTAssertTrue(store.hasIdentity(forOrigin: originB))
        XCTAssertTrue(store.hasUnderlyingKeychainItem(forFingerprint: "shared-corp-fp"))

        // Delete Profile B -> last reference gone, underlying Keychain item is deleted.
        store.handleServerDeleted(profileB)
        XCTAssertFalse(store.hasIdentity(forOrigin: originB))
        XCTAssertFalse(store.hasUnderlyingKeychainItem(forFingerprint: "shared-corp-fp"))
    }

    // MARK: - Share Extension mTLS Access Policy & Error Classification (PA-365 Round 1)

    func testExtensionAccessPolicyAndClientCertificateErrorClassification() throws {
        XCTAssertNil(
            MTLSIdentityLifecyclePolicy.extensionAccessError(
                profileUsesMTLS: true,
                hasLocalIdentity: true
            ),
            "PaidRelease Share Extension with shared Keychain access group proceeds directly"
        )
        let missingMsg = try XCTUnwrap(
            MTLSIdentityLifecyclePolicy.extensionAccessError(
                profileUsesMTLS: true,
                hasLocalIdentity: false
            )
        )
        XCTAssertTrue(missingMsg.lowercased().contains("open pocketagent to send"))
        XCTAssertNil(
            MTLSIdentityLifecyclePolicy.extensionAccessError(
                profileUsesMTLS: false,
                hasLocalIdentity: false
            )
        )

        XCTAssertTrue(
            MTLSIdentityLifecyclePolicy.isClientCertificateTransportError(
                URLError(.clientCertificateRequired)
            )
        )
        XCTAssertTrue(
            MTLSIdentityLifecyclePolicy.isClientCertificateTransportError(
                URLError(.clientCertificateRejected)
            )
        )
        XCTAssertFalse(
            MTLSIdentityLifecyclePolicy.isClientCertificateTransportError(
                URLError(.timedOut)
            )
        )

        // Verify SharedServerSnapshot round-trips `mtlsProfileIDs` and decodes legacy JSON.
        let p1 = try ServerProfile(name: "mTLS Hub", urlString: "https://mtls.example.com")
        let p2 = try ServerProfile(name: "Plain", urlString: "https://plain.example.com")
        let snap = SharedServerSnapshot(
            profiles: [p1, p2],
            activeProfileID: p1.id,
            mtlsProfileIDs: [p1.id, UUID()] // unknown UUID must be filtered out
        )
        XCTAssertEqual(snap.mtlsProfileIDs, [p1.id])
        XCTAssertTrue(snap.hasMTLSIdentity(forProfileID: p1.id))
        XCTAssertFalse(snap.hasMTLSIdentity(forProfileID: p2.id))

        let encoded = try JSONEncoder().encode(snap)
        let decoded = try JSONDecoder().decode(SharedServerSnapshot.self, from: encoded)
        XCTAssertEqual(decoded.mtlsProfileIDs, [p1.id])
    }
}
