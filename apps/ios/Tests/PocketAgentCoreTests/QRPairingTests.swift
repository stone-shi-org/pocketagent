import Foundation
import XCTest
#if canImport(CoreImage) && canImport(UIKit)
import CoreImage
import UIKit
#endif
@testable import PocketAgentCore

private final class MockDeviceAuthTransport: HeadlessHTTPTransport, @unchecked Sendable {
    private let handler: @Sendable (URLRequest) throws -> (Data, Int, [String: String])

    init(handler: @escaping @Sendable (URLRequest) throws -> (Data, Int, [String: String])) {
        self.handler = handler
    }

    func data(for request: URLRequest, originGuard: OriginGuard) async throws -> (Data, HTTPURLResponse) {
        guard let url = request.url, originGuard.isSameOriginNavigation(url: url) else {
            throw HeadlessClientError.crossOriginRedirectRefused
        }
        let (data, status, headers) = try handler(request)
        let response = HTTPURLResponse(
            url: url,
            statusCode: status,
            httpVersion: "HTTP/1.1",
            headerFields: headers
        )!
        return (data, response)
    }

    func streamSSE(
        for request: URLRequest,
        originGuard: OriginGuard,
        maxBytes: Int,
        onLine: @Sendable (String) -> Bool
    ) async throws -> HTTPURLResponse {
        let (_, response) = try await data(for: request, originGuard: originGuard)
        return response
    }
}

final class QRPairingTests: XCTestCase {

    // MARK: - QRPairingParser Validation (Zero-Secret Invariant)

    func testParsesValidHTTPSAndLANHTTPPairingURIs() throws {
        let https = try QRPairingParser.parse(
            "pocketagent://pair?url=https%3A%2F%2Fhub.example.com%2F&name=Home%20Hub"
        ).get()
        XCTAssertEqual(https.normalizedURLString, "https://hub.example.com")
        XCTAssertEqual(https.origin, Origin(scheme: "https", host: "hub.example.com", port: 443))
        XCTAssertEqual(https.name, "Home Hub")

        let lanHTTP = try QRPairingParser.parse(
            "pocketagent://pair?url=http%3A%2F%2F192.168.1.42%3A8787"
        ).get()
        XCTAssertEqual(lanHTTP.normalizedURLString, "http://192.168.1.42:8787")
        XCTAssertEqual(lanHTTP.origin, Origin(scheme: "http", host: "192.168.1.42", port: 8787))
        XCTAssertNil(lanHTTP.name)

        let tailscale = try QRPairingParser.parse(
            "pocketagent://pair?url=http%3A%2F%2F100.64.0.10%3A8788&name=Tailscale%20Hub"
        ).get()
        XCTAssertEqual(tailscale.normalizedURLString, "http://100.64.0.10:8788")
        XCTAssertEqual(tailscale.name, "Tailscale Hub")
    }

    func testRejectsNonHTTPSchemesEmbeddedCredentialsAndNonOriginPaths() {
        let nonHTTP = [
            "pocketagent://pair?url=javascript%3Aalert(1)",
            "pocketagent://pair?url=file%3A%2F%2F%2Fetc%2Fpasswd",
            "pocketagent://pair?url=ftp%3A%2F%2Ffiles.example.com",
            "pocketagent://pair?url=ws%3A%2F%2Fhub.example.com",
            "pocketagent://pair?url=data%3Atext%2Fhtml%2C%3Cscript%3E",
            "https://hub.example.com",
            "pocketagent://connect?url=https%3A%2F%2Fhub.example.com",
        ]
        for uri in nonHTTP {
            let result = QRPairingParser.parse(uri)
            if case .success = result {
                XCTFail("Expected QRPairingParser to reject non-http(s) / wrong-scheme URI: \(uri)")
            }
        }

        // Rejects embedded credentials in either inner URL or outer URI.
        XCTAssertEqual(
            QRPairingParser.parse("pocketagent://pair?url=https%3A%2F%2Fadmin%3Apass%40hub.example.com"),
            .failure(.embeddedCredentials)
        )
        XCTAssertEqual(
            QRPairingParser.parse("pocketagent://user:secret@pair?url=https%3A%2F%2Fhub.example.com"),
            .failure(.embeddedCredentials)
        )

        // Rejects non-origin subpaths, queries, and fragments.
        XCTAssertEqual(
            QRPairingParser.parse("pocketagent://pair?url=https%3A%2F%2Fhub.example.com%2Fapi%2Flogin"),
            .failure(.nonOriginURL)
        )
        XCTAssertEqual(
            QRPairingParser.parse("pocketagent://pair?url=https%3A%2F%2Fhub.example.com#frag"),
            .failure(.fragmentNotAllowed)
        )
    }

    func testRejectsAnySecretsTokensCookiesOrDisallowedQueryParamsInQR() {
        let secretQueryURIs = [
            "pocketagent://pair?url=https%3A%2F%2Fhub.example.com&token=supersecret123",
            "pocketagent://pair?url=https%3A%2F%2Fhub.example.com&secret=abc",
            "pocketagent://pair?url=https%3A%2F%2Fhub.example.com&cookie=pocketagent_sid%3Dxyz",
            "pocketagent://pair?url=https%3A%2F%2Fhub.example.com&sid=xyz",
            "pocketagent://pair?url=https%3A%2F%2Fhub.example.com&deviceSecret=abc123",
            "pocketagent://pair?url=https%3A%2F%2Fhub.example.com&userCode=K7M2-P9QW",
            "pocketagent://pair?url=https%3A%2F%2Fhub.example.com&auth=bearer",
            "pocketagent://pair?url=https%3A%2F%2Fhub.example.com&pocketagent_sid=rawcookie",
        ]
        for uri in secretQueryURIs {
            XCTAssertEqual(
                QRPairingParser.parse(uri),
                .failure(.secretDetected),
                "Expected .secretDetected for \(uri)"
            )
        }

        // Rejects credential-like strings smuggled inside `name`.
        let secretLabelURIs = [
            "pocketagent://pair?url=https%3A%2F%2Fhub.example.com&name=pah_1234567890abcdef",
            "pocketagent://pair?url=https%3A%2F%2Fhub.example.com&name=pam_1234567890abcdef",
            "pocketagent://pair?url=https%3A%2F%2Fhub.example.com&name=Bearer%20abcdef123456",
            "pocketagent://pair?url=https%3A%2F%2Fhub.example.com&name=pocketagent_sid%3Dabcdef",
            "pocketagent://pair?url=https%3A%2F%2Fhub.example.com&name=sk-1234567890abcdefghijkl",
        ]
        for uri in secretLabelURIs {
            XCTAssertEqual(
                QRPairingParser.parse(uri),
                .failure(.secretDetected),
                "Expected .secretDetected for secret in label: \(uri)"
            )
        }

        // Rejects arbitrary unknown or duplicate query parameters.
        XCTAssertEqual(
            QRPairingParser.parse("pocketagent://pair?url=https%3A%2F%2Fhub.example.com&extra=1"),
            .failure(.disallowedQueryParameter("extra"))
        )
        XCTAssertEqual(
            QRPairingParser.parse("pocketagent://pair?url=https%3A%2F%2Fa.example.com&url=https%3A%2F%2Fb.example.com"),
            .failure(.duplicateQueryParameter("url"))
        )
    }

    // MARK: - PA-224 Start -> Poll State Machine & Cookie Extraction

    func testStateMachineRequiresExplicitUserConfirmationBeforeDeviceAuth() throws {
        let payload = try QRPairingParser.parse(
            "pocketagent://pair?url=https%3A%2F%2Fhub.example.com&name=Home%20Hub"
        ).get()
        let probe = HealthProbeSuccess(
            normalizedURLString: "https://hub.example.com",
            kind: .hub,
            version: "0.1.0",
            protocolRange: ProtocolRange(min: 1, max: 1),
            uptimeSeconds: 42,
            transportNotice: nil
        )

        var machine = DeviceAuthPairingStateMachine()
        machine.receiveScannedPayload(payload)
        XCTAssertEqual(machine.state, .probing(payload))

        // Confirming before probe completes is refused.
        XCTAssertNil(machine.confirmAndStartAuth(explicitUserConfirmation: true))

        machine.receiveProbeSuccess(probe)
        XCTAssertEqual(machine.state, .awaitingConfirmation(payload: payload, probe: probe))

        // Implicit confirmation (`false`) is refused.
        XCTAssertNil(machine.confirmAndStartAuth(explicitUserConfirmation: false))
        XCTAssertEqual(machine.state, .awaitingConfirmation(payload: payload, probe: probe))

        // Explicit confirmation transitions to `.startingAuth`.
        XCTAssertEqual(machine.confirmAndStartAuth(explicitUserConfirmation: true), payload)
        XCTAssertEqual(machine.state, .startingAuth(payload: payload))

        // Start succeeds -> `.waitingForApproval`.
        let nowMs: Int64 = 1_700_000_000_000
        machine.receiveStartSuccess(
            DeviceAuthStartResponseDTO(
                userCode: "K7M2-P9QW",
                deviceSecret: "secret_256bit_token_value",
                expiresAt: nowMs + 300_000,
                pollIntervalMs: 2_000
            ),
            nowMs: nowMs
        )
        XCTAssertEqual(machine.state.activeDeviceSecret, "secret_256bit_token_value")

        // Pending poll keeps waiting.
        machine.receivePollOutcome(.pending(expiresAtMs: nowMs + 300_000), nowMs: nowMs + 2_000)
        if case .waitingForApproval(_, let code, _, _, _) = machine.state {
            XCTAssertEqual(code, "K7M2-P9QW")
        } else {
            XCTFail("Expected .waitingForApproval")
        }

        // Approved poll with valid same-origin HttpOnly cookie succeeds and wipes deviceSecret.
        let cookie = DeviceAuthSessionCookie(
            name: "pocketagent_hub_sid",
            value: "session_abc123",
            domain: "hub.example.com",
            path: "/",
            isSecure: true,
            isHTTPOnly: true,
            sameSitePolicy: "Strict"
        )
        machine.receivePollOutcome(
            .approved(expiresAtMs: nowMs + 86_400_000, cookies: [cookie], secureCookieOverPlainHTTP: false),
            nowMs: nowMs + 4_000
        )
        XCTAssertNil(machine.state.activeDeviceSecret)
        XCTAssertEqual(
            machine.state,
            .approved(payload: payload, cookies: [cookie], expiresAtMs: nowMs + 86_400_000)
        )
    }

    func testStateMachineExpiryAndDenyNeverDecayIntoApprovalAndWipeSecret() throws {
        let payload = try QRPairingParser.parse("pocketagent://pair?url=http%3A%2F%2F192.168.1.50%3A8787").get()
        let probe = HealthProbeSuccess(
            normalizedURLString: "http://192.168.1.50:8787",
            kind: .standalone,
            version: "0.1.0",
            protocolRange: ProtocolRange(min: 1, max: 1),
            uptimeSeconds: 10,
            transportNotice: nil
        )
        let nowMs: Int64 = 1_700_000_000_000

        // Expiry path: local deadline elapsed -> `.expired`, never `.approved`.
        var expiring = DeviceAuthPairingStateMachine()
        expiring.receiveScannedPayload(payload)
        expiring.receiveProbeSuccess(probe)
        XCTAssertNotNil(expiring.confirmAndStartAuth(explicitUserConfirmation: true))
        expiring.receiveStartSuccess(
            DeviceAuthStartResponseDTO(
                userCode: "ABCD-EFGH",
                deviceSecret: "secret_to_wipe",
                expiresAt: nowMs + 300_000,
                pollIntervalMs: 2_000
            ),
            nowMs: nowMs
        )
        expiring.checkLocalExpiry(nowMs: nowMs + 300_000)
        XCTAssertEqual(expiring.state, .expired(payload: payload))
        XCTAssertNil(expiring.state.activeDeviceSecret)

        // Deny path: `.denied` wipes `deviceSecret`.
        var denying = DeviceAuthPairingStateMachine()
        denying.receiveScannedPayload(payload)
        denying.receiveProbeSuccess(probe)
        XCTAssertNotNil(denying.confirmAndStartAuth(explicitUserConfirmation: true))
        denying.receiveStartSuccess(
            DeviceAuthStartResponseDTO(
                userCode: "WXYZ-2345",
                deviceSecret: "secret_denied",
                expiresAt: nowMs + 300_000,
                pollIntervalMs: 2_000
            ),
            nowMs: nowMs
        )
        denying.receivePollOutcome(.denied, nowMs: nowMs + 5_000)
        XCTAssertEqual(denying.state, .denied(payload: payload))
        XCTAssertNil(denying.state.activeDeviceSecret)

        // Secure cookie over plain HTTP surfaces actionable guidance instead of silent failure.
        var misconfigured = DeviceAuthPairingStateMachine()
        misconfigured.receiveScannedPayload(payload)
        misconfigured.receiveProbeSuccess(probe)
        XCTAssertNotNil(misconfigured.confirmAndStartAuth(explicitUserConfirmation: true))
        misconfigured.receiveStartSuccess(
            DeviceAuthStartResponseDTO(
                userCode: "MNPQ-6789",
                deviceSecret: "secret_http",
                expiresAt: nowMs + 300_000,
                pollIntervalMs: 2_000
            ),
            nowMs: nowMs
        )
        let secureCookie = DeviceAuthSessionCookie(
            name: "pocketagent_sid",
            value: "sid_123",
            domain: "192.168.1.50",
            path: "/",
            isSecure: true,
            isHTTPOnly: true
        )
        misconfigured.receivePollOutcome(
            .approved(expiresAtMs: nowMs + 86_400_000, cookies: [secureCookie], secureCookieOverPlainHTTP: true),
            nowMs: nowMs + 5_000
        )
        if case .failed(_, let message, let canRetry) = misconfigured.state {
            XCTAssertTrue(message.contains("POCKETAGENT_COOKIE_SECURE=false"))
            XCTAssertFalse(canRetry)
        } else {
            XCTFail("Expected .failed with POCKETAGENT_COOKIE_SECURE guidance")
        }
    }

    func testDeviceAuthClientStartPollAndHttpOnlyCookieExtraction() async throws {
        let baseURL = "http://192.168.1.50:8787"
        let transport = MockDeviceAuthTransport { request in
            switch request.url?.path {
            case "/api/auth/device/start":
                return (
                    Data(#"{"userCode":"K7M2-P9QW","deviceSecret":"dev_secret_256bit_abc","expiresAt":1700000300000,"pollIntervalMs":2000}"#.utf8),
                    200,
                    ["Content-Type": "application/json"]
                )
            case "/api/auth/device/poll":
                return (
                    Data(#"{"status":"approved","ok":true,"expiresAt":1702592000000}"#.utf8),
                    200,
                    [
                        "Content-Type": "application/json",
                        "Set-Cookie": "pocketagent_sid=live_sid_value_123; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000",
                    ]
                )
            default:
                return (Data("{}".utf8), 404, [:])
            }
        }

        let client = DeviceAuthClient(transport: transport)
        let started = try await client.start(baseURLString: baseURL, userAgent: "PocketAgent-iOS/0.1.0")
        XCTAssertEqual(started.userCode, "K7M2-P9QW")
        XCTAssertEqual(started.deviceSecret, "dev_secret_256bit_abc")

        let outcome = try await client.poll(
            baseURLString: baseURL,
            deviceSecret: started.deviceSecret,
            userAgent: "PocketAgent-iOS/0.1.0"
        )
        guard case .approved(_, let cookies, let secureOverHTTP) = outcome else {
            XCTFail("Expected .approved poll outcome")
            return
        }
        XCTAssertFalse(secureOverHTTP)
        XCTAssertEqual(cookies.count, 1)
        XCTAssertEqual(cookies[0].name, "pocketagent_sid")
        XCTAssertEqual(cookies[0].value, "live_sid_value_123")
        XCTAssertEqual(cookies[0].domain, "192.168.1.50")
        XCTAssertTrue(cookies[0].isHTTPOnly)
        XCTAssertFalse(cookies[0].isSecure)
        XCTAssertNotNil(cookies[0].makeHTTPCookie())
    }

    func testCookieExtractorIgnoresCrossDomainAndNonSessionCookies() throws {
        let originGuard = try XCTUnwrap(OriginGuard(allowedURLString: "https://hub.example.com"))
        let pollURL = try XCTUnwrap(URL(string: "https://hub.example.com/api/auth/device/poll"))
        let response = HTTPURLResponse(
            url: pollURL,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: [
                "Set-Cookie": "other_cookie=abc; Domain=hub.example.com; Path=/, pocketagent_hub_sid=evil; Domain=evil.example.com; Path=/",
            ]
        )!
        let extracted = DeviceAuthCookieExtractor.extract(
            from: response,
            for: pollURL,
            originGuard: originGuard
        )
        XCTAssertTrue(extracted.cookies.isEmpty)
        XCTAssertFalse(extracted.secureCookieOverPlainHTTP)
    }

    @MainActor
    func testProfileCommitIsDeferredUntilApprovedLeavingNoHalfSavedProfileOnCancelOrFailure() throws {
        let store = ServerStore(persistence: InMemoryServerStorePersistence())
        XCTAssertTrue(store.profiles.isEmpty)
        XCTAssertNil(store.activeProfile)

        let payload = try QRPairingParser.parse(
            "pocketagent://pair?url=https%3A%2F%2Fhub.example.com&name=Home%20Hub"
        ).get()
        let probe = HealthProbeSuccess(
            normalizedURLString: "https://hub.example.com",
            kind: .hub,
            version: "0.2.0",
            protocolRange: ProtocolRange(min: 1, max: 1),
            uptimeSeconds: 100,
            transportNotice: nil
        )
        let target = PendingQRPairingTarget(payload: payload, probe: probe, displayName: "Home Hub")

        var machine = DeviceAuthPairingStateMachine()
        XCTAssertFalse(machine.state.shouldCommitProfile)

        machine.receiveScannedPayload(payload)
        XCTAssertFalse(machine.state.shouldCommitProfile)

        machine.receiveProbeSuccess(probe)
        XCTAssertFalse(machine.state.shouldCommitProfile)

        // Confirming starts device auth WITHOUT saving/selecting a profile yet.
        XCTAssertNotNil(machine.confirmAndStartAuth(explicitUserConfirmation: true))
        XCTAssertFalse(machine.state.shouldCommitProfile)
        XCTAssertTrue(store.profiles.isEmpty)

        let nowMs: Int64 = 1_700_000_000_000
        machine.receiveStartSuccess(
            DeviceAuthStartResponseDTO(
                userCode: "K7M2-P9QW",
                deviceSecret: "secret_value",
                expiresAt: nowMs + 300_000,
                pollIntervalMs: 2_000
            ),
            nowMs: nowMs
        )
        XCTAssertFalse(machine.state.shouldCommitProfile)
        XCTAssertTrue(store.profiles.isEmpty)

        // Denial or reset leaves zero half-saved profile in ServerStore.
        machine.receivePollOutcome(.denied, nowMs: nowMs + 2_000)
        XCTAssertFalse(machine.state.shouldCommitProfile)
        XCTAssertTrue(store.profiles.isEmpty)

        // Retry -> approval transitions `shouldCommitProfile` to true, and committing
        // saves + selects the profile once.
        XCTAssertNotNil(machine.confirmAndStartAuth(explicitUserConfirmation: true))
        machine.receiveStartSuccess(
            DeviceAuthStartResponseDTO(
                userCode: "ABCD-EFGH",
                deviceSecret: "secret_value_2",
                expiresAt: nowMs + 310_000,
                pollIntervalMs: 2_000
            ),
            nowMs: nowMs + 5_000
        )
        let cookie = DeviceAuthSessionCookie(
            name: "pocketagent_hub_sid",
            value: "sid_live",
            domain: "hub.example.com",
            path: "/",
            isSecure: true,
            isHTTPOnly: true
        )
        machine.receivePollOutcome(
            .approved(expiresAtMs: nowMs + 86_400_000, cookies: [cookie], secureCookieOverPlainHTTP: false),
            nowMs: nowMs + 7_000
        )
        XCTAssertTrue(machine.state.shouldCommitProfile)

        let saved = try QRPairingProfileCommitter.commit(target: target, into: store)
        XCTAssertEqual(store.profiles.count, 1)
        XCTAssertEqual(store.activeProfileID, saved.id)
        XCTAssertEqual(saved.name, "Home Hub")
        XCTAssertEqual(saved.urlString, "https://hub.example.com")

        // Re-pairing the same existing origin updates metadata in place without duplicating.
        let repairedTarget = PendingQRPairingTarget(
            payload: payload,
            probe: HealthProbeSuccess(
                normalizedURLString: "https://hub.example.com",
                kind: .hub,
                version: "0.3.0",
                protocolRange: ProtocolRange(min: 1, max: 1),
                uptimeSeconds: 5,
                transportNotice: nil
            ),
            displayName: "Renamed Hub"
        )
        let repaired = try QRPairingProfileCommitter.commit(target: repairedTarget, into: store)
        XCTAssertEqual(store.profiles.count, 1)
        XCTAssertEqual(repaired.id, saved.id)
        XCTAssertEqual(repaired.name, "Renamed Hub")
        XCTAssertEqual(repaired.lastVersion, "0.3.0")
        XCTAssertEqual(store.activeProfileID, saved.id)
    }

    #if canImport(CoreImage) && canImport(UIKit)
    func testAppleCoreImageDecodesWebEncodedQRMatrixIntoValidPairingPayload() throws {
        // Exact Version 5-M QR matrix generated by `apps/web/src/agent/qr-code.ts` for
        // `pocketagent://pair?url=https%3A%2F%2Fhub.example.com&name=Home%20Hub`.
        let rows = [
            "1111111000110011000001010001101111111",
            "1000001001010000110011100001101000001",
            "1011101011011111101001000011101011101",
            "1011101010101101111000100110001011101",
            "1011101010010100011011110100101011101",
            "1000001011011110110000001001001000001",
            "1111111010101010101010101010101111111",
            "0000000011100001111101001001000000000",
            "1011111001100001100001010111101111100",
            "1101100100111011001011010100000100100",
            "0100011001111001100101101001111110011",
            "1101100100101011000111001011111110010",
            "0111001110111111011110111111111010110",
            "1101010011010110100100110110100101000",
            "0011101000111011001010100111110110111",
            "0011110010100000100010000010111100011",
            "1111111001000110001011111110001011101",
            "0001110100111001100001000000100101000",
            "1001111101100100011011001101110111011",
            "1100000101111000101001001001100000001",
            "0100101100001110000000100100011011101",
            "0001100011010110011101111110010101100",
            "0000011001101111010011001011111100111",
            "1010000101010010011001100010100000001",
            "1101011000110001100001010110011011100",
            "1001000111110011001011111100100100110",
            "1000001000101101110100001111111011011",
            "1010110101001111001111111011001110001",
            "1011011000011111010100001111111111111",
            "0000000010000000101010010011100010010",
            "1111111000001101101010101010101010011",
            "1000001010101001100100011011100010011",
            "1011101010011001001011100101111110111",
            "1011101010111111110001011001101010001",
            "1011101010101110001011100011110100011",
            "1000001001001110101001100011110001001",
            "1111111011000010110010000110000101111",
        ]
        let modulePx = 6
        let quiet = 4
        let side = (rows.count + quiet * 2) * modulePx
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1.0
        format.opaque = true
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: side, height: side), format: format)
        let image = renderer.image { ctx in
            UIColor.white.setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: side, height: side))
            UIColor.black.setFill()
            for (r, row) in rows.enumerated() {
                for (c, ch) in row.enumerated() where ch == "1" {
                    ctx.fill(CGRect(
                        x: (c + quiet) * modulePx,
                        y: (r + quiet) * modulePx,
                        width: modulePx,
                        height: modulePx
                    ))
                }
            }
        }
        let ciImage = try XCTUnwrap(CIImage(image: image))
        let detector = try XCTUnwrap(CIDetector(
            ofType: CIDetectorTypeQRCode,
            context: nil,
            options: [CIDetectorAccuracy: CIDetectorAccuracyHigh]
        ))
        let features = detector.features(in: ciImage).compactMap { $0 as? CIQRCodeFeature }
        let decodedString = try XCTUnwrap(features.first?.messageString)
        XCTAssertEqual(decodedString, "pocketagent://pair?url=https%3A%2F%2Fhub.example.com&name=Home%20Hub")

        let parsed = try QRPairingParser.parse(decodedString).get()
        XCTAssertEqual(parsed.normalizedURLString, "https://hub.example.com")
        XCTAssertEqual(parsed.name, "Home Hub")
    }
    #endif
}
